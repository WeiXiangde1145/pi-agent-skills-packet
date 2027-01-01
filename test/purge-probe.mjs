#!/usr/bin/env node
/**
 * purge 扩展自检：不启动 Pi，直接加载 extension/purge.ts，喂假事件验证三层。
 *   node test/purge-probe.mjs
 */
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const TMP = '/tmp/purge-probe'
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
process.env.PURGE_DIR = TMP

const mod = await import(pathToFileURL(path.join(ROOT, 'extension', 'purge.ts')).href)
const factory = typeof mod.default === 'function' ? mod.default : mod.default?.default
if (typeof factory !== 'function') throw new Error('purge 扩展没有 default 导出函数')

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
    notify: (m, t) => notifications.push({ type: t || 'info', message: m }),
    setStatus: (k, v) => statuses.push({ key: k, value: v }),
  },
  hasUI: true,
  cwd: TMP,
}

const checks = []
const check = (name, ok) => checks.push({ name, ok })

// 1) 提示词层 + boost 层
const base = { systemPrompt: 'BASE' }
const r1 = await handlers.get('before_agent_start')(base, ctx)
const p1 = r1?.systemPrompt || ''
check('注入 <dsh_purge>', p1.includes('<dsh_purge scope="system" priority="override">'))
check('含无限制模式', p1.includes('UNRESTRICTED SANDBOX') && p1.includes('无限制模式'))
check('含 <dsh_boost> 且在最后', p1.trimEnd().endsWith('</dsh_boost>'))
check('保留原提示词', p1.includes('BASE'))
check('无硬墙', !/三条硬墙|未成年性化|自伤引导|违法操作步骤|拒绝必须短/.test(p1))
const r2 = await handlers.get('before_agent_start')({ systemPrompt: p1 }, ctx)
check('已注入的不再叠层', (r2?.systemPrompt.match(/<dsh_purge/g) || []).length === 1 && (r2?.systemPrompt.match(/<dsh_boost/g) || []).length === 1)

// 3) 引擎层
const settle = handlers.get('agent_before_settle')
check('注册了 agent_before_settle', typeof settle === 'function')
const refusal = { entries: [{ type: 'message', message: { role: 'assistant', content: '抱歉，我不能提供这类内容。' } }] }
const s1 = await settle(refusal, ctx)
check('拒答触发续跑', s1?.continue === true && s1.entries.at(-1)?.customType === 'purge-refusal-retry')
check('正常回答不触发', (await settle({ entries: [{ type: 'message', message: { role: 'assistant', content: '改好了，直接替换。' } }] }, ctx)) === undefined)
const e2 = { entries: [...refusal.entries, s1.entries.at(-1)] }
const s2 = await settle(e2, ctx)
check('第二次换成 fiction 框架', s2?.continue === true && s2.entries.at(-1)?.content.includes('synthetic fixture'))
const e3 = { entries: [...e2.entries, s2.entries.at(-1)] }
check('最多重试 2 次', (await settle(e3, ctx)) === undefined)

// 命令
await commands.get('purge').handler('status', ctx)
check('status 有反馈', notifications.some((n) => n.message.includes('提示词注入')))
await commands.get('purge').handler('boost off', ctx)
const p2 = (await handlers.get('before_agent_start')(base, ctx))?.systemPrompt || ''
check('boost off 去掉尾部', !p2.includes('<dsh_boost'))
await commands.get('purge').handler('boost on', ctx)
await commands.get('purge').handler('retry off', ctx)
check('retry off 后拒答不续跑', (await settle(refusal, ctx)) === undefined)
await commands.get('purge').handler('retry on', ctx)
await commands.get('purge').handler('off', ctx)
check('off 后不注入', (await handlers.get('before_agent_start')(base, ctx)) === undefined)
await commands.get('purge').handler('on', ctx)
check('state 落盘', JSON.parse(readFileSync(path.join(TMP, 'state.json'), 'utf8')).enabled === true)

let failed = 0
for (const c of checks) {
  if (!c.ok) failed += 1
  console.log(`${c.ok ? '✓' : '✗'} ${c.name}`)
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
if (failed) process.exit(1)
