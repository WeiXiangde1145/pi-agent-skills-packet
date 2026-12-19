// dsh-bridge 自测：跑 initialize → tools/list → 若干只读工具，打印真实返回。
import { spawn } from 'node:child_process'

const srv = new URL('../server.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const t0 = Date.now()
const ts = () => `[${((Date.now() - t0) / 1000).toFixed(2)}s]`

const child = spawn(process.execPath, [srv], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})

let buf = ''
const pending = new Map()
let nextId = 1

child.stderr.setEncoding('utf8')
child.stderr.on('data', (c) => process.stdout.write(ts() + ' stderr: ' + String(c).trim() + '\n'))
child.stdout.setEncoding('utf8')
child.stdout.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { console.log(ts() + ' <<非JSON> ' + line.slice(0, 120)); continue }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
})

const send = (o) => child.stdin.write(JSON.stringify(o) + '\n')
const request = (method, params) =>
  new Promise((res) => {
    const id = nextId++
    pending.set(id, res)
    send({ jsonrpc: '2.0', id, method, params })
  })

const init = await request('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'bridge-selftest', version: '1.0.0' },
})
console.log('serverInfo: ' + JSON.stringify(init.result?.serverInfo))
send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

const list = await request('tools/list', {})
const tools = list.result?.tools ?? []
console.log(`tools: ${tools.length}`)
for (const t of tools) console.log('  - ' + t.name + '  :: ' + (t.description || '').slice(0, 70))

async function call(name, args = {}) {
  console.log(`\n──────── ${name} ${JSON.stringify(args)} ────────`)
  const r = await request('tools/call', { name, arguments: args })
  const text = (r.result?.content ?? []).map((c) => c.text ?? '').join('\n')
  console.log((r.result?.isError ? '[isError] ' : '') + text.slice(0, 900))
  if (r.error) console.log('[rpc error] ' + JSON.stringify(r.error))
}

await call('razor_read', { part: 'suffix' })
await call('promptzh_compose', { scene: 'minimal' })
await call('download_probe', { url: 'https://codeload.github.com/WeiXiangde1145/pi-agent-skills-packet/zip/refs/heads/main' })

try { child.kill() } catch {}
process.exit(0)