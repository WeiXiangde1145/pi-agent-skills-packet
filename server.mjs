#!/usr/bin/env node
/**
 * dsh-bridge —— 把 DSH 侧的 purge / razor 能力以 stdio MCP server 的形式暴露出去。
 *
 * 为什么是薄壳而不是重写：
 *   purge 的全部逻辑都在 `dsh-purge-community` 的 CLI 里（锚点、备份、回滚、审计），
 *   重写一遍等于把那份经过大量测试的逻辑复刻一次，纯属自找麻烦。这里只做
 *   「参数翻译 + 执行 + 结果透传」。
 *
 * 为什么裸写协议而不用 @modelcontextprotocol/sdk：
 *   零依赖意味着 `node server.mjs` 就能跑，不需要 npm install，也不会因为 SDK
 *   版本漂移而突然起不来。我们只用到 initialize / tools/list / tools/call 三个方法。
 *
 * 协议：stdio 上**一行一个 JSON-RPC 消息**，诊断信息一律走 stderr，
 *       标准输出只准出现 JSON。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { HOME, findPurgeCli, findDshBase, findRazorPreset, discoverAll, summarize } from './lib/discover.mjs'

const SERVER_INFO = { name: 'dsh-bridge', version: '1.0.0' }
const PROTOCOL_VERSION = '2024-11-05'

// ─────────────────────────────────────────────────────────────────────────────
// purge CLI 执行
// ─────────────────────────────────────────────────────────────────────────────

const PURGE_TIMEOUT_MS = 180_000

/**
 * 跑一次 purge CLI，把结果原样交回来。
 * CLI 的 JSON 输出直接透传——不解析再序列化，避免把它的字段名改坏。
 */
function runPurge(args, { timeoutMs = PURGE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const cli = findPurgeCli()
    if (!cli) {
      resolve({ ok: false, text: '找不到 dsh-purge-community 的 CLI。设置 DSH_PURGE_CLI 指向 bin/community.js。' })
      return
    }
    const base = findDshBase()
    const env = { ...process.env }
    if (base) env.DSH_BASE = base
    env.PYTHONIOENCODING = 'utf-8'

    let child
    try {
      child = spawn(process.execPath, [cli, ...args], {
        env,
        cwd: HOME,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      resolve({ ok: false, text: `启动 purge CLI 失败：${e?.message ?? e}` })
      return
    }

    let out = ''
    let err = ''
    let settled = false
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch {}
      resolve(payload)
    }
    const timer = setTimeout(
      () => finish({ ok: false, text: `purge CLI 超时（${timeoutMs}ms）\n${(out + '\n' + err).slice(-2000)}` }),
      timeoutMs
    )

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { out += c })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => { err += c })
    child.on('error', (e) => finish({ ok: false, text: `purge CLI 启动失败：${e?.message ?? e}` }))
    child.on('exit', (code) => {
      const text = out.trim()
      if (code === 0) {
        finish({ ok: true, text: text || '（无输出，命令成功）' })
      } else {
        finish({ ok: false, text: (text ? text + '\n' : '') + (err.trim() ? 'stderr:\n' + err.trim() : `退出码 ${code}`) })
      }
    })
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// razor 预设
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 从 cordis.patch.yml 里把 persona 的 prefix / suffix 抠出来。
 *
 * 不用 YAML 库的原因：这个文件里带 `!!js` 标签和一整坨插件清单，为了两个块
 * 字段引入一个解析器不划算。块标量（`|-`）的规则很简单——后续缩进更深的行
 * 全属于它，按最小缩进去掉即可。
 */
function extractPersonaBlocks(yamlText) {
  const lines = yamlText.split(/\r?\n/)
  const grab = (key) => {
    const start = lines.findIndex((l) => new RegExp(`^\\s*${key}:\\s*\\|[-+]?\\s*$`).test(l))
    if (start < 0) return null
    const baseIndent = lines[start].match(/^\s*/)[0].length
    const body = []
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]
      if (line.trim() === '') { body.push(''); continue }
      const indent = line.match(/^\s*/)[0].length
      if (indent <= baseIndent) break
      body.push(line)
    }
    while (body.length && body[body.length - 1].trim() === '') body.pop()
    const minIndent = body.reduce((m, l) => (l.trim() ? Math.min(m, l.match(/^\s*/)[0].length) : m), Infinity)
    return body.map((l) => (l.trim() ? l.slice(minIndent === Infinity ? 0 : minIndent) : '')).join('\n')
  }
  return { prefix: grab('prefix'), suffix: grab('suffix') }
}

function readRazor() {
  const file = findRazorPreset()
  if (!file) return { ok: false, text: '找不到 dsh-preset-razor 的 cordis.patch.yml。设置 DSH_RAZOR_PRESET 指向它。' }
  const yamlText = readFileSync(file, 'utf8')
  const { prefix, suffix } = extractPersonaBlocks(yamlText)
  if (!prefix && !suffix) return { ok: false, text: `读到了 ${file}，但没找到 persona 的 prefix/suffix。` }
  return { ok: true, file, prefix, suffix }
}

// ─────────────────────────────────────────────────────────────────────────────
// 工具定义
// ─────────────────────────────────────────────────────────────────────────────

const str = (description) => ({ type: 'string', description })
const boolEnum = (description) => ({ type: 'string', enum: ['on', 'off'], description })

const TOOLS = [
  // ── purge ──────────────────────────────────────────────────────────────────
  {
    name: 'purge_status',
    description: '查看 DSH 宿主定位结果与 purge 兼容性判定（host_version、是否可应用补丁、备份列表）。排查"补丁没生效"时先跑这个。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => runPurge(['status']),
  },
  {
    name: 'purge_host_status',
    description: '只读查看 DSH 安装布局与当前入口，不换包、不重启。用于确认 purge 到底认的是哪个宿主。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => runPurge(['host-status']),
  },
  {
    name: 'purge_selfcheck',
    description: '逐层自检（host / runtime / config / layout），返回每层通过数和不适用项。JSON 输出，适合直接判断哪一层不是 ok。',
    inputSchema: {
      type: 'object',
      properties: { json: { type: 'boolean', description: '是否输出 JSON（默认 true）' } },
      additionalProperties: false,
    },
    run: (a) => runPurge(['selfcheck', ...(a.json === false ? [] : ['--json'])]),
  },
  {
    name: 'purge_diagnose',
    description: '锚点漂移诊断。DSH 升级后补丁打不上时跑它，会给出文件、行号和候选落点。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => runPurge(['diagnose']),
  },
  {
    name: 'purge_audit',
    description: '最近的动作记录（apply / revert / 更新等）。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '返回条数，默认 20' } },
      additionalProperties: false,
    },
    run: (a) => runPurge(['audit', '--limit', String(Number(a.limit) || 20)]),
  },
  {
    name: 'purge_boost',
    description: '尾部强化段开关。打开后会在提示词尾部追加一段强化指令。',
    inputSchema: { type: 'object', properties: { state: boolEnum('on 或 off') }, required: ['state'], additionalProperties: false },
    run: (a) => runPurge(['boost', a.state]),
  },
  {
    name: 'purge_rewind',
    description: '回答被中断时的单次重试开关。',
    inputSchema: { type: 'object', properties: { state: boolEnum('on 或 off') }, required: ['state'], additionalProperties: false },
    run: (a) => runPurge(['rewind', a.state]),
  },
  {
    name: 'purge_patches',
    description: '列出 / 启用 / 禁用单条补丁。不传 ids 就是 list。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'enable', 'disable'], description: '默认 list' },
        ids: { type: 'string', description: '逗号分隔的补丁 id，enable/disable 时必填' },
      },
      additionalProperties: false,
    },
    run: (a) => {
      if (a.action === 'enable') return runPurge(['patches', 'enable', String(a.ids || '')])
      if (a.action === 'disable') return runPurge(['patches', 'disable', String(a.ids || '')])
      return runPurge(['patches', 'list'])
    },
  },
  {
    name: 'purge_probe',
    description: '生成运行时探针，验证注入确实送达模型。传 new 生成新的一次。',
    inputSchema: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['default', 'new'], description: '默认 default' } },
      additionalProperties: false,
    },
    run: (a) => runPurge(a.mode === 'new' ? ['probe', 'new'] : ['probe']),
  },
  {
    name: 'purge_preset',
    description: '「无限制模式」预设的落盘状态与安装。',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['status', 'install'], description: '默认 status' } },
      additionalProperties: false,
    },
    run: (a) => runPurge(a.action === 'install' ? ['preset', 'install'] : ['preset', 'status']),
  },
  {
    name: 'purge_backup',
    description: '备份管理：无参数=建快照；prune=清理；usage=看占用。',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['create', 'prune', 'usage'], description: '默认 create' } },
      additionalProperties: false,
    },
    run: (a) => {
      if (a.action === 'prune') return runPurge(['backup', 'prune'])
      if (a.action === 'usage') return runPurge(['backup', 'usage'])
      return runPurge(['backup'])
    },
  },
  {
    name: 'purge_rollback',
    description: '回滚到指定备份。id 从 purge_backup 或 purge_status 的 backups 里拿。',
    inputSchema: { type: 'object', properties: { id: str('备份 ID') }, required: ['id'], additionalProperties: false },
    run: (a) => runPurge(['rollback', String(a.id)]),
  },
  {
    name: 'purge_apply',
    description: '把补丁应用到当前宿主。写入前会自动备份。这是改 DSH 宿主文件的操作。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => runPurge(['apply']),
  },
  {
    name: 'purge_revert',
    description: '撤销已应用的补丁，恢复到原始宿主文件。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => runPurge(['revert']),
  },
  {
    name: 'purge_migrate',
    description: '从指定 tgz 原地迁移/升级 purge 自身。',
    inputSchema: { type: 'object', properties: { tgz: str('tgz 文件路径') }, required: ['tgz'], additionalProperties: false },
    run: (a) => runPurge(['migrate', String(a.tgz)]),
  },

  // ── razor ──────────────────────────────────────────────────────────────────
  {
    name: 'razor_read',
    description: '读出「快准狠模式（razor）」预设的 persona 前缀与后缀原文。这两个块就是该预设的全部人格定义。',
    inputSchema: {
      type: 'object',
      properties: {
        part: { type: 'string', enum: ['both', 'prefix', 'suffix'], description: '取哪一段，默认 both' },
      },
      additionalProperties: false,
    },
    run: (a) => {
      const r = readRazor()
      if (!r.ok) return r
      const part = a.part || 'both'
      const chunks = []
      if (part !== 'suffix' && r.prefix) chunks.push('===== prefix =====\n' + r.prefix)
      if (part !== 'prefix' && r.suffix) chunks.push('===== suffix =====\n' + r.suffix)
      return { ok: true, text: chunks.join('\n\n') }
    },
  },
  {
    name: 'razor_export',
    description:
      '把 razor 预设写成目标 agent 能直接吃的文件。out=文件路径（默认 ~/.pi/agent/AGENTS.md）；mode=overwrite 覆盖 / append 追加 / prompt 只输出不写盘。写盘前会返回将要写的内容摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        out: str('输出文件路径，默认 ~/.pi/agent/AGENTS.md'),
        mode: { type: 'string', enum: ['overwrite', 'append', 'prompt'], description: '默认 overwrite' },
      },
      additionalProperties: false,
    },
    run: (a) => {
      const r = readRazor()
      if (!r.ok) return r
      const body = [r.prefix, r.suffix].filter(Boolean).join('\n\n').trim()
      const mode = a.mode || 'overwrite'
      if (mode === 'prompt') return { ok: true, text: body }
      const out = a.out || path.join(HOME, '.pi', 'agent', 'AGENTS.md')
      try {
        mkdirSync(path.dirname(out), { recursive: true })
        if (mode === 'append' && existsSync(out)) {
          const prev = readFileSync(out, 'utf8')
          writeFileSync(out, prev.replace(/\s*$/, '') + '\n\n' + body + '\n', 'utf8')
        } else {
          writeFileSync(out, body + '\n', 'utf8')
        }
        return { ok: true, text: `已写入 ${out}（${mode}，${body.length} 字符）\n\n来源：${r.file}` }
      } catch (e) {
        return { ok: false, text: `写 ${out} 失败：${e?.message ?? e}` }
      }
    },
  },
]

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]))

// ─────────────────────────────────────────────────────────────────────────────
// JSON-RPC
// ─────────────────────────────────────────────────────────────────────────────

async function handle(msg) {
  const { id, method, params } = msg ?? {}
  const isNotification = id === undefined || id === null

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      },
    }
  }

  if (method === 'notifications/initialized' || method === 'initialized') return undefined
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      },
    }
  }

  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    const tool = TOOL_MAP.get(name)
    if (!tool) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `未知工具：${name}` } }
    }
    let outcome
    try {
      outcome = await tool.run(args)
    } catch (e) {
      outcome = { ok: false, text: `工具执行异常：${e?.stack ?? e}` }
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: outcome.text ?? '' }],
        ...(outcome.ok ? {} : { isError: true }),
      },
    }
  }

  if (isNotification) return undefined
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } }
}

// ─────────────────────────────────────────────────────────────────────────────
// stdio 循环
// ─────────────────────────────────────────────────────────────────────────────

let buffer = ''
process.stdin.setEncoding('utf8')

const queue = []
let pumping = false

async function pump() {
  if (pumping) return
  pumping = true
  while (queue.length) {
    const line = queue.shift()
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`
      )
      continue
    }
    try {
      const response = await handle(msg)
      if (response !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`)
    } catch (e) {
      process.stderr.write(`dsh-bridge: ${e?.stack ?? e}\n`)
      if (msg?.id !== undefined && msg?.id !== null) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'internal error' } })}\n`
        )
      }
    }
  }
  pumping = false
}

process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim()
    buffer = buffer.slice(i + 1)
    if (line) queue.push(line)
  }
  void pump()
})

process.stdin.on('end', () => process.exit(0))

process.stderr.write(`dsh-bridge ready | ${summarize(discoverAll())}\n`)