#!/usr/bin/env node
/**
 * dsh-bridge —— 把 DSH 侧的 razor 预设能力以 stdio MCP server 的形式暴露出去。
 *
 * 为什么裸写协议而不用 @modelcontextprotocol/sdk：
 *   零依赖意味着 `node server.mjs` 就能跑，不需要 npm install，也不会因为 SDK
 *   版本漂移而突然起不来。我们只用到 initialize / tools/list / tools/call 三个方法。
 *
 * 协议：stdio 上**一行一个 JSON-RPC 消息**，诊断信息一律走 stderr，
 *       标准输出只准出现 JSON。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { HOME, findRazorPreset, discoverAll, summarize } from './lib/discover.mjs'

const SERVER_INFO = { name: 'dsh-bridge', version: '1.1.0' }
const PROTOCOL_VERSION = '2024-11-05'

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

const TOOLS = [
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