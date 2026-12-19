#!/usr/bin/env node
/**
 * dsh-bridge —— 把 DSH 侧的 razor 预设和 dsh-prompt-zh 中文规则以 stdio MCP server
 * 的形式暴露出去。
 *
 * 为什么只搬「文本资产」：
 *   razor 是 cordis.patch.yml 里的 persona 块；prompt-zh 是一堆规则常量。
 *   两者本质都是文本，MCP 能做的是把它们读出来、组合好、交给 Pi。
 *   至于 prompt-zh 真正干的活——拦截 system-prompt/assemble 改写宿主提示词——
 *   那是进程内的 Cordis 钩子，MCP 协议层做不到，所以这里只做可移植的那部分。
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

import { HOME, PROFILES, findRazorPreset, discoverAll, summarize } from './lib/discover.mjs'
import { loadRules, compose, SCENES } from './lib/promptzh.mjs'
import { loadCua, createCuaTools } from './lib/cua.mjs'
import { createFirecrawlTools, describeFirecrawl } from './lib/firecrawl.mjs'
import { createDownloadTools, describeDownload, DEFAULT_DIR, taskList } from './lib/download.mjs'
import { createVisionTools } from './lib/vision.mjs'

const SERVER_INFO = { name: 'dsh-bridge', version: '1.10.0' }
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

  // ── promptzh ───────────────────────────────────────────────────────────────
  {
    name: 'promptzh_read',
    description:
      '读 dsh-prompt-zh 的中文规则原文：语言锁、尾段三节规范、英文洗刷锚点、短版提醒、身份行。' +
      '本机装了该插件就优先读它的，没装则用内置副本（会标出 source 与 drift）。',
    inputSchema: {
      type: 'object',
      properties: {
        part: {
          type: 'string',
          enum: ['all', 'thinking', 'section', 'anchor', 'short', 'identity'],
          description: '取哪一段，默认 all',
        },
      },
      additionalProperties: false,
    },
    run: (a) => {
      const { source, version, rules, drift } = loadRules(HOME, PROFILES)
      const part = a.part || 'all'
      const chunks = []
      const pick = (k) => {
        if (part !== 'all' && part !== k) return
        if (k === 'thinking') chunks.push('===== 语言锁（persona-prefix）=====\n' + rules.thinkingLang)
        if (k === 'section') chunks.push('===== 尾段三节规范 =====\n' + rules.sectionLines.join('\n'))
        if (k === 'anchor') chunks.push('===== 英文洗刷锚点 =====\n' + rules.washoutAnchor)
        if (k === 'short') chunks.push('===== 短版提醒 =====\n' + rules.shortRule)
        if (k === 'identity') chunks.push('===== 身份行 =====\n' + rules.identity)
      }
      for (const k of ['thinking', 'section', 'anchor', 'short', 'identity']) pick(k)
      if (!chunks.length) return { ok: false, text: `未知的 part：${part}（可用 all/thinking/section/anchor/short/identity）` }
      const head = `来源：${source === 'builtin' ? '内置副本' : source}\n版本：${version}` +
        (drift.length ? `\n⚠️ 与内置副本有差异的常量：${drift.join(', ')}` : '')
      return { ok: true, text: head + '\n\n' + chunks.join('\n\n') }
    },
  },
  {
    name: 'promptzh_export',
    description:
      '把中文规则组合成目标 agent 能直接吃的文件。' +
      'scene=full（身份+语言锁+尾段三节）/ coding（只要精确任务那套）/ chat（只锁语言，不催证伪）/ minimal（一条短规则）。' +
      'out 默认 ~/.pi/agent/AGENTS.md；mode=overwrite 覆盖 / append 追加 / prompt 只输出不写盘。',
    inputSchema: {
      type: 'object',
      properties: {
        scene: { type: 'string', enum: SCENES, description: '默认 full' },
        out: str('输出文件路径，默认 ~/.pi/agent/AGENTS.md'),
        mode: { type: 'string', enum: ['overwrite', 'append', 'prompt'], description: '默认 overwrite' },
      },
      additionalProperties: false,
    },
    run: (a) => {
      const { rules, source } = loadRules(HOME, PROFILES)
      const scene = a.scene || 'full'
      const body = compose(scene, rules).trim()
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
        return {
          ok: true,
          text: `已写入 ${out}（${mode}，scene=${scene}，${body.length} 字符）\n\n来源：${source === 'builtin' ? '内置副本' : source}`,
        }
      } catch (e) {
        return { ok: false, text: `写 ${out} 失败：${e?.message ?? e}` }
      }
    },
  },
  {
    name: 'promptzh_compose',
    description:
      '按场景预览组合结果，不写盘。用来在覆盖 AGENTS.md 之前先看看会写成什么样。',
    inputSchema: {
      type: 'object',
      properties: {
        scene: { type: 'string', enum: SCENES, description: '默认 full' },
      },
      additionalProperties: false,
    },
    run: (a) => {
      const { rules } = loadRules(HOME, PROFILES)
      const body = compose(a.scene || 'full', rules)
      return { ok: true, text: body }
    },
  },
]

// ─────────────────────────────────────────────────────────────────────────────
// firecrawl（网页抓取）
//   和 cua 不同，这块不需要原生模块，永远可用 —— 但是免 key 只开
//   scrape / search，map / crawl 得有 key 才出现（没 key 必然 401）。
// ─────────────────────────────────────────────────────────────────────────────

for (const t of createFirecrawlTools()) {
  TOOLS.push({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    run: t.run,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// download（自研下载引擎）
//   不依赖任何外部下载器：Node 原生 http/https + Range 多段 + 断点续传。
//   任务表在内存里，后台跑，用 download_status 追进度。
// ─────────────────────────────────────────────────────────────────────────────

for (const t of createDownloadTools()) {
  TOOLS.push({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    run: t.run,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// vision（读字 / 看二次元图）
//   两个工具都是 python 子进程：see_image 走 RapidOCR，tag_image 走 WD14。
//   依赖没装时不报错也不隐藏 —— 工具照常出现在 tools/list 里，
//   调用时才告诉你缺什么、怎么装。这比让模型「发现不了这个能力」好。
// ─────────────────────────────────────────────────────────────────────────────

for (const t of createVisionTools()) {
  TOOLS.push({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    run: t.run,
  })
}

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]))

// ─────────────────────────────────────────────────────────────────────────────
// cua（可选）
//   装不上就整块跳过 —— 不是 Windows、或没跑 npm install，桥本体照常工作。
//   这里的 annotations 会被扩展 cua-guard 拿去决定要不要拦。
// ─────────────────────────────────────────────────────────────────────────────

const cua = loadCua()
if (cua.core) {
  for (const t of createCuaTools(cua.core)) {
    TOOLS.push({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      run: async (args) => {
        const t0 = Date.now()
        const out = await t.handler(args)
        return { ok: true, text: JSON.stringify({ ...out, ms: Date.now() - t0 }) }
      },
    })
  }
  TOOL_MAP.clear()
  for (const t of TOOLS) TOOL_MAP.set(t.name, t)
} else {
  console.error(`[dsh-bridge] cua 不可用：${cua.error}`)
}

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
        tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({
          name,
          description,
          inputSchema,
          ...(annotations ? { annotations } : {}),
        })),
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

// stdin 关闭后不能直接 exit：管道输入时（`node server.mjs < req.jsonl`）文件
// 一瞬间就读完了，而此时 tools/call 可能还在跑（下载一个文件要好几秒）。
// 先等队列排空，再等后台任务跑完（最多 60s），最后才退出。
process.stdin.on('end', () => {
  const t0 = Date.now()
  const wait = () => {
    const busy = pumping || queue.length > 0 || taskList().some((t) => t.status === 'running' || t.status === 'probing')
    if (!busy || Date.now() - t0 > 60000) process.exit(0)
    else setTimeout(wait, 100)
  }
  wait()
})

const fc = describeFirecrawl()
const dl = describeDownload()
process.stderr.write(
  `dsh-bridge ready | ${summarize(discoverAll())} | firecrawl=${fc.tools} | download=${dl.tools} (${DEFAULT_DIR})\n`
)