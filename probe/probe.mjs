// 探测脚本：对候选 MCP server 跑 initialize + tools/list，打印真实工具清单。
// 只用于验证，不参与生产运行。
import { spawn } from 'node:child_process'

function probe({ label, command, args, cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let buf = ''
    let stderr = ''
    const pending = new Map()
    let nextId = 1
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch {}
      resolve(result)
    }

    const timer = setTimeout(
      () => done({ label, ok: false, error: 'timeout', stderr: stderr.slice(-900), tools: [] }),
      25000
    )

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => {
      buf += c
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id)
          pending.delete(msg.id)
          p(msg)
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000) })
    child.on('error', (e) => done({ label, ok: false, error: String(e.message), stderr: '', tools: [] }))

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
    const request = (method, params) => new Promise((res) => {
      const id = nextId++
      pending.set(id, res)
      send({ jsonrpc: '2.0', id, method, params })
    })

    ;(async () => {
      const init = await request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'bridge-probe', version: '1.0.0' },
      })
      if (init.error) return done({ label, ok: false, error: 'initialize: ' + JSON.stringify(init.error), stderr: stderr.slice(-900), tools: [] })
      send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const list = await request('tools/list', {})
      if (list.error) return done({ label, ok: false, error: 'tools/list: ' + JSON.stringify(list.error), stderr: stderr.slice(-900), tools: [] })
      const tools = (list.result?.tools ?? []).map((t) => ({ name: t.name, desc: (t.description || '').slice(0, 90) }))
      done({ label, ok: true, serverInfo: init.result?.serverInfo, count: tools.length, tools })
    })()
  })
}

const HOME = process.env.USERPROFILE
const targets = [
  {
    label: 'freesearch (dsh-free-search)',
    command: 'node',
    args: [`${HOME}\\.dsh\\profiles\\desktop\\node_modules\\dsh-free-search\\bin\\mcp.js`],
  },
  {
    label: 'bilibili (bili-duty python)',
    command: `${HOME}\\.dsh\\bili-duty\\.venv\\Scripts\\python.exe`,
    args: [`${HOME}\\.dsh\\bili-duty\\mcp_server.py`],
    cwd: `${HOME}\\.dsh\\bili-duty`,
  },
]

for (const t of targets) {
  const r = await probe(t)
  console.log('\n================ ' + r.label + ' ================')
  if (!r.ok) {
    console.log('FAILED: ' + r.error)
    if (r.stderr) console.log('stderr tail:\n' + r.stderr)
  } else {
    console.log('serverInfo: ' + JSON.stringify(r.serverInfo))
    console.log('tool count: ' + r.count)
    for (const x of r.tools) console.log(`  - ${x.name}  ${x.desc}`)
  }
}