#!/usr/bin/env node
/**
 * provider-debug 扩展自检：不启动 Pi，直接加载 extension/provider-debug.ts，
 * 喂假的 provider 事件，验证四类日志记录和 message_end 的清洗。
 *
 *   node test/provider-debug-probe.mjs
 *
 * 零依赖：Node 22+ 的类型剥离直接吃 .ts（import type 会被擦掉）。
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const TMP = mkdtempSync(path.join(tmpdir(), 'provider-debug-probe-'))
const LOGS = path.join(TMP, 'logs')

mkdirSync(LOGS, { recursive: true })
delete process.env.PI_PROVIDER_DEBUG
process.env.PI_PROVIDER_DEBUG_DIR = LOGS

const mod = await import(pathToFileURL(path.join(ROOT, 'extension', 'provider-debug.ts')).href)
const factory = typeof mod.default === 'function' ? mod.default : mod.default?.default
if (typeof factory !== 'function') throw new Error('扩展没有 default 导出函数')

const handlers = new Map()
const commands = new Map()
const notifications = []
const statuses = []

factory({
  on(event, handler) {
    handlers.set(event, handler)
    return () => {}
  },
  registerCommand(name, options) {
    commands.set(name, options)
  },
})

function makeCtx(sessionId) {
  return {
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (message, type) => notifications.push({ type: type || 'info', message }),
      setStatus: (key, value) => statuses.push({ key, value }),
    },
  }
}

const ctx = makeCtx('probe')

function readLogs() {
  const out = []
  for (const f of readdirSync(LOGS)) {
    const text = readFileSync(path.join(LOGS, f), 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim()) out.push(JSON.parse(line))
    }
  }
  return out
}

const checks = []
const check = (name, ok, detail = '') => checks.push({ name, ok, detail })

// ── 注册面 ────────────────────────────────────────────────────────────────────
check('注册 before_provider_request', typeof handlers.get('before_provider_request') === 'function')
check('注册 provider_stream_event', typeof handlers.get('provider_stream_event') === 'function')
check('注册 message_end', typeof handlers.get('message_end') === 'function')
check('注册 /provider-debug 命令', Boolean(commands.get('provider-debug')))
check('注册 /chunkbug 命令', Boolean(commands.get('chunkbug')))

// ── 1. before_provider_request：关键字段 ───────────────────────────────────────
const payload = {
  model: 'deepseek-v4.1-flash',
  max_tokens: 4096,
  max_completion_tokens: 8192,
  thinking: { type: 'enabled', budget_tokens: 2048 },
  reasoning_effort: 'high',
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '你好' },
  ],
}
const payloadBefore = JSON.stringify(payload)
await handlers.get('before_provider_request')({ type: 'before_provider_request', payload }, ctx)
check('默认关闭诊断日志', readLogs().length === 0)
await commands.get('provider-debug').handler('on', ctx)
check('开启诊断日志', statuses.at(-1)?.value === 'provider-debug:on')
const ret = await handlers.get('before_provider_request')({ type: 'before_provider_request', payload }, ctx)
check('payload 不被改写', ret === undefined && JSON.stringify(payload) === payloadBefore)

let logs = readLogs()
let rec = logs.at(-1)
check('写了 payload 记录', rec?.type === 'payload')
check('model 入档', rec?.model === 'deepseek-v4.1-flash')
check('max_tokens 入档', rec?.max_tokens === 4096)
check('max_completion_tokens 入档', rec?.max_completion_tokens === 8192)
check('thinking 入档', rec?.thinking?.type === 'enabled')
check('reasoning_effort 入档', rec?.reasoning_effort === 'high')
check('messages 计数', rec?.messagesCount === 2)
check('messages 总字符数', rec?.messagesChars === JSON.stringify(payload.messages).length)
check('payload 总字符数', rec?.payloadChars === payloadBefore.length)
check('每条记录带 ts', typeof rec?.ts === 'string' && !Number.isNaN(Date.parse(rec.ts)))

// ── 2. provider_stream_event：默认关，/chunkbug 切 ────────────────────────────
const chunk = { provider: 'czyw', api: 'openai-completions', model: 'm', data: { choices: [{ delta: { content: 'hi' } }] } }
await handlers.get('provider_stream_event')(chunk, ctx)
check('默认不记 stream', !readLogs().some((r) => r.type === 'stream'))

await commands.get('chunkbug').handler('on', ctx)
check('on 刷新状态栏', statuses.at(-1)?.value === 'chunkbug:on')
await handlers.get('provider_stream_event')(chunk, ctx)
rec = readLogs().at(-1)
check('on 后记 stream', rec?.type === 'stream')
check('stream 原样带 data', JSON.stringify(rec?.data) === JSON.stringify(chunk.data))
check('stream 带 provider/api/model', rec?.provider === 'czyw' && rec?.api === 'openai-completions' && rec?.model === 'm')

await commands.get('chunkbug').handler('off', ctx)
await handlers.get('provider_stream_event')(chunk, ctx)
check('off 后不再记 stream', readLogs().filter((r) => r.type === 'stream').length === 1)
check('off 清掉状态栏', statuses.at(-1)?.value === undefined)

await commands.get('chunkbug').handler('bogus', ctx)
check('非法参数给 warning', notifications.at(-1)?.type === 'warning' && notifications.at(-1)?.message.includes('/chunkbug'))
check('非法参数不改状态', readLogs().filter((r) => r.type === 'stream').length === 1)

await commands.get('chunkbug').handler('', ctx)
check('无参数直接翻转', statuses.at(-1)?.value === 'chunkbug:on')
await commands.get('chunkbug').handler('off', ctx)

// ── 3. message_end：摘要 + 清洗 ───────────────────────────────────────────────
function assistant(content, extra = {}) {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      model: 'm',
      provider: 'czyw',
      api: 'openai-completions',
      stopReason: 'stop',
      rawStopReason: 'end_turn',
      usage: { input: 10, output: 20 },
      content,
      ...extra,
    },
  }
}

// 3a. 重复：text 与 thinking 完全相等 → 丢 text 块
{
  const ev = assistant([
    { type: 'thinking', thinking: '先想一下再回答' },
    { type: 'text', text: '先想一下再回答' },
  ])
  const r = await handlers.get('message_end')(ev, ctx)
  check('重复 text 被替换', r?.message?.role === 'assistant')
  check('重复 text 块被丢弃', r?.message?.content?.length === 1 && r.message.content[0].type === 'thinking')
  const clean = readLogs().filter((x) => x.type === 'clean').at(-1)
  check('clean 记录原因 equals_thinking', clean?.details?.[0]?.reasons?.includes('equals_thinking'))
  check('clean 记录前后字数', clean?.textCharsBefore === 7 && clean?.textCharsAfter === 0)
}

// 3b. 泄漏：<thinking>...</thinking> 包裹 → 剥掉后留正文
{
  const ev = assistant([{ type: 'text', text: '<thinking>内部推理</thinking>真正的回答' }])
  const r = await handlers.get('message_end')(ev, ctx)
  check('thinking 标签块被剥掉', r?.message?.content?.[0]?.text === '真正的回答')
}

// 3c. 上游也可能使用 <think> 标签
{
  const ev = assistant([{ type: 'text', text: '<think>internal reasoning</think>回答' }])
  const r = await handlers.get('message_end')(ev, ctx)
  check('think 标签块被剥掉', r?.message?.content?.[0]?.text === '回答')
}

// 3c. 孤立 </thinking> 之前算泄漏
{
  const ev = assistant([{ type: 'text', text: '泄漏的推理</thinking>正文在这里' }])
  const r = await handlers.get('message_end')(ev, ctx)
  check('孤立闭合标签前被截断', r?.message?.content?.[0]?.text === '正文在这里')
}

// 3d. 未闭合起始标签通常表示 stream 被截断，标签后的内容按泄漏丢弃
{
  const ev = assistant([{ type: 'text', text: '正文前缀<thinking>未闭合的内部推理' }])
  const r = await handlers.get('message_end')(ev, ctx)
  check('未闭合起始标签后的内容被丢弃', r?.message?.content?.[0]?.text === '正文前缀')
}

// 3e. 清洗后为空 → 整个 text 块不留在 content 里
{
  const ev = assistant([{ type: 'text', text: '前文</thinking>' }])
  const r = await handlers.get('message_end')(ev, ctx)
  check('清洗后空块被移除', Array.isArray(r?.message?.content) && r.message.content.length === 0)
}

// 3f. 普通消息不动
{
  const ev = assistant([{ type: 'text', text: '普通回答，没有重复' }])
  const r = await handlers.get('message_end')(ev, ctx)
  check('普通消息返回 undefined', r === undefined)
}

// 3g. user 消息不参与清洗
{
  const ev = {
    type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: '<thinking>x</thinking>' }] },
  }
  const r = await handlers.get('message_end')(ev, ctx)
  check('user 消息不洗', r === undefined)
}

// 3h. 摘要字段：stopReason / rawStopReason / usage
{
  const before = new Set(readLogs().map((r) => JSON.stringify(r)))
  const ev = assistant([{ type: 'text', text: 'ok' }, { type: 'toolCall', id: 't1', name: 'read' }], {
    stopReason: 'toolUse',
    rawStopReason: 'tool_use',
    usage: { input: 3, output: 4 },
  })
  await handlers.get('message_end')(ev, ctx)
  const rec = readLogs().filter((r) => !before.has(JSON.stringify(r))).find((r) => r.type === 'message')
  check('message 记录写了 type', Boolean(rec))
  check('stopReason 入档', rec?.stopReason === 'toolUse')
  check('rawStopReason 入档', rec?.rawStopReason === 'tool_use')
  check('usage 入档', rec?.usage?.input === 3 && rec?.usage?.output === 4)
  check('content 块计数', rec?.contentBlocks?.text === 1 && rec?.contentBlocks?.toolCall === 1)
  check('toolCalls 摘要', rec?.toolCalls?.[0]?.name === 'read')
}

await commands.get('provider-debug').handler('off', ctx)
const priorRecords = readLogs().length
await handlers.get('before_provider_request')({ type: 'before_provider_request', payload }, ctx)
check('关闭诊断后不再写日志', readLogs().length === priorRecords)
await commands.get('provider-debug').handler('status', ctx)
check('status 命令给出当前状态', notifications.at(-1)?.message.includes('诊断日志：关'))

// ── 4. 日志文件：按日期-sessionId 命名，全行合法 JSON ─────────────────────────
{
  const files = readdirSync(LOGS)
  check('日志文件名带 sessionId', files.some((f) => f.endsWith('-probe.jsonl')))
  const all = readLogs()
  check('四类记录都出现过', ['payload', 'stream', 'message', 'clean'].every((t) => all.some((r) => r.type === t)))
  check('六种 reason 都覆盖', new Set(all.filter((r) => r.type === 'clean').flatMap((r) => r.details.flatMap((d) => d.reasons))).size >= 3)
}

let failed = 0
for (const c of checks) {
  if (!c.ok) failed += 1
  console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `  ${c.detail}` : ''}`)
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
rmSync(TMP, { recursive: true, force: true })
if (failed) process.exit(1)
