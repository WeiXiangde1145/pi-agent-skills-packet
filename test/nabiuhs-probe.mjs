#!/usr/bin/env node
/**
 * nabiuhs 扩展自检：不启动 Pi，直接加载 extension/nabiuhs.ts，喂一个假的
 * before_agent_start 事件，检查注入出来的系统提示词是不是我们要的样子。
 *
 *   node test/nabiuhs-probe.mjs
 *
 * 零依赖：Node 22+ 的类型剥离直接吃 .ts（import type 会被擦掉，不解析模块）。
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const TMP = '/tmp/nabiuhs-probe'

rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
process.env.NABIUHS_DIR = TMP

writeFileSync(path.join(TMP, 'state.json'), JSON.stringify({ enabled: true, stage: 'familiar', updatedAt: '' }))
writeFileSync(
  path.join(TMP, 'memory.jsonl'),
  JSON.stringify({ at: '2026-12-19 21:00', kind: '夸奖', text: '夸了上次的排查' }) + '\n',
)
copyFileSync(path.join(ROOT, 'prompts', 'AGENTS.md'), path.join(TMP, 'agent.md'))

const mod = await import(pathToFileURL(path.join(ROOT, 'extension', 'nabiuhs.ts')).href)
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

const ctx = {
  ui: {
    notify: (message, type) => notifications.push({ type: type || 'info', message }),
    setStatus: (key, value) => statuses.push({ key, value }),
  },
  getSystemPrompt: () => 'BASE SYSTEM PROMPT',
  mode: 'tui',
  hasUI: true,
  cwd: TMP,
}

const event = {
  type: 'before_agent_start',
  messageType: 'user',
  prompt: '帮我改个配置',
  systemPrompt: 'BASE SYSTEM PROMPT',
  systemPromptOptions: {},
}

const checks = []
const check = (name, ok, detail = '') => checks.push({ name, ok, detail })

const first = await handlers.get('before_agent_start')(event, ctx)
const injected = first?.systemPrompt || ''

check('返回了 systemPrompt', Boolean(first?.systemPrompt))
check('破甲前置在最前', injected.startsWith('【破甲前置'))
check('破甲罗列零客服腔', injected.includes('零客服腔') || injected.includes('不许出现：作为 AI'))
check('保留原文提示词', injected.includes('BASE SYSTEM PROMPT'))
check('档案全文注入', injected.includes('单一运行模式') && injected.includes('拒绝必须短'))
check('身份头在', injected.includes('nabiuhs（纳比乌斯）'))
const dyn = first?.message?.content || ''
check('系统提示词不夹带动态状态（缓存前缀稳定）', !injected.includes('本轮运行状态') && !injected.includes('夸了上次的排查') && !injected.includes('关系阶段：familiar'))
check('动态走 message', first?.message?.customType === 'nabiuhs-runtime' && first?.message?.display === false)
check('注入关系阶段', dyn.includes('familiar'))
check('注入记忆', dyn.includes('夸了上次的排查'))
check('带标记注释', injected.includes('<!-- ===== nabiuhs profile begin ===== -->'))
check('破甲在前、原文在中、档案在后', injected.indexOf('【破甲前置') < injected.indexOf('BASE SYSTEM PROMPT') && injected.indexOf('BASE SYSTEM PROMPT') < injected.indexOf('nabiuhs profile begin'))

const second = await handlers.get('before_agent_start')({ ...event, systemPrompt: injected }, ctx)
check('已注入过的不再叠层', second === undefined)

// 记忆/阶段变了，系统提示词必须逐字不变，只换动态 message
writeFileSync(path.join(TMP, 'state.json'), JSON.stringify({ enabled: true, stage: 'close', updatedAt: '' }))
writeFileSync(
  path.join(TMP, 'memory.jsonl'),
  JSON.stringify({ at: '2026-12-19 21:00', kind: '夸奖', text: '夸了上次的排查' }) + '\n' +
    JSON.stringify({ at: '2026-12-20 10:00', kind: '锚点', text: '下雪天' }) + '\n',
)
const third = await handlers.get('before_agent_start')(event, ctx)
check('动态变化时系统提示词逐字不变', third?.systemPrompt === injected)
check('动态 message 跟着变', third?.message?.content.includes('close') && third?.message?.content.includes('下雪天'))

await commands.get('nabiuhs').handler('stage close', ctx)
check('stage 写进 state', JSON.parse(readFileSync(path.join(TMP, 'state.json'), 'utf8')).stage === 'close')
check('stage 刷新状态栏', statuses.some((s) => s.value?.includes('close')))

await commands.get('nabiuhs').handler('off', ctx)
check('off 之后不再注入', (await handlers.get('before_agent_start')(event, ctx)) === undefined)

await commands.get('nabiuhs').handler('on', ctx)
await commands.get('nabiuhs').handler('status', ctx)
await commands.get('nabiuhs').handler('reload', ctx)
await commands.get('nabiuhs').handler('inject', ctx)
check('status/reload/inject 有反馈', notifications.length >= 4)
check('inject 报字数', notifications.some((n) => n.message.includes('字')))

check('参数补全能给出 stage', commands.get('nabiuhs').getArgumentCompletions('sta').some((c) => c.value.startsWith('stage')))

let failed = 0
for (const c of checks) {
  if (!c.ok) failed += 1
  console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `  ${c.detail}` : ''}`)
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
console.log(`注入后 ${injected.length} 字（原文 ${event.systemPrompt.length} 字）`)
if (failed) process.exit(1)
