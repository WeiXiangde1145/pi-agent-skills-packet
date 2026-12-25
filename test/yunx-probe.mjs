#!/usr/bin/env node
/**
 * yunx 扩展自检：不启动 Pi，直接加载 extension/yunx.ts，喂假 ctx，
 * 验证 /yunx 命令的分发、cookie 罐读写、参数补全，以及 lib/yunx.mjs 的基础函数。
 *
 *   node test/yunx-probe.mjs
 *
 * 零依赖：Node 22+ 的类型剥离直接吃 .ts（import type 会被擦掉）。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const TMP = '/tmp/yunx-probe'

rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
process.env.YUNX_DIR = TMP

const mod = await import(path.join(ROOT, 'extension', 'yunx.ts'))
const factory = typeof mod.default === 'function' ? mod.default : mod.default?.default
if (typeof factory !== 'function') throw new Error('扩展没有 default 导出函数')

const commands = new Map()
factory({
  on() {
    return () => {}
  },
  registerCommand(name, options) {
    commands.set(name, options)
  },
})

const notifications = []
const confirmAnswers = []
const ctx = {
  ui: {
    notify: (message, type) => notifications.push({ type: type || 'info', message }),
  },
  hasUI: true,
  confirm: async () => confirmAnswers.shift() ?? true,
}
// ctx.ui.confirm 才是扩展实际调用的位置
ctx.ui.confirm = async () => confirmAnswers.shift() ?? true

const checks = []
const check = (name, ok, detail = '') => checks.push({ name, ok, detail })

const cmd = commands.get('yunx')
check('/yunx 注册了', Boolean(cmd))
check('有 getArgumentCompletions', typeof cmd?.getArgumentCompletions === 'function')

// ── 无参数：列出网盘 ──
await cmd.handler('', ctx)
check('无参数给出用法', notifications.at(-1)?.message.includes('/yunx open'))
check('清单含蓝奏云', notifications.at(-1)?.message.includes('lanzou'))

// ── status：cookie 罐路径 ──
await cmd.handler('status', ctx)
check('status 报 cookie 罐路径', notifications.at(-1)?.message.includes('cookies.json'))

// ── 写入 cookie 罐 → status 看得到 ──
const jar = { lanzou: { phpdisk_info: 'abc' } }
writeFileSync(path.join(TMP, 'cookies.json'), JSON.stringify(jar), 'utf8')
await cmd.handler('status', ctx)
check('status 看到已存 cookie', notifications.at(-1)?.message.includes('cookie:1'))

// ── logout 单个网盘 ──
confirmAnswers.push(true)
await cmd.handler('logout lanzou', ctx)
check('logout 清掉指定网盘', Object.keys(JSON.parse(readFileSync(path.join(TMP, 'cookies.json'), 'utf8'))).length === 0)

// ── logout 全部 ──
writeFileSync(path.join(TMP, 'cookies.json'), JSON.stringify({ baidu: { BDUSS: 'x' }, quark: { __puus: 'y' } }), 'utf8')
confirmAnswers.push(true)
await cmd.handler('logout', ctx)
check('logout 清空全部', JSON.stringify(JSON.parse(readFileSync(path.join(TMP, 'cookies.json'), 'utf8'))) === '{}')

// ── 未知子命令 ──
await cmd.handler('nonsense', ctx)
check('未知子命令有提示', notifications.at(-1)?.message.includes('未知子命令'))

// ── open 未知网盘 ──
await cmd.handler('open nosuchpan', ctx)
check('open 未知网盘有提示', notifications.at(-1)?.message.includes('未知网盘'))

// ── 参数补全 ──
const comp1 = cmd.getArgumentCompletions('op')
check('补全 open', Array.isArray(comp1) && comp1.some((c) => c.value === 'open'))
const comp2 = cmd.getArgumentCompletions('open lan')
check('补全 open 后的网盘', Array.isArray(comp2) && comp2.some((c) => c.value === 'open lanzou'))
const comp3 = cmd.getArgumentCompletions('sta')
check('补全 status', Array.isArray(comp3) && comp3.some((c) => c.value === 'status'))

// ── lib/yunx.mjs 基础函数 ──
const lib = await import(path.join(ROOT, 'lib', 'yunx.mjs'))
check('detectPan 蓝奏云分站', lib.detectPan('https://www.lanzoux.com/i12345') === 'lanzou')
check('detectPan 百度', lib.detectPan('https://pan.baidu.com/s/abc') === 'baidu')
check('detectPan 未知域', lib.detectPan('https://example.com/x') === null)
check('工具数 6', lib.createYunxTools().length === 6)
check('cookieHeader 拼装', lib.cookieHeader({ a: '1', b: '2', c: '' }) === 'a=1; b=2')
check('cookie 罐读写', (() => {
  lib.setCookies('lanzou', { phpdisk_info: 'zzz' })
  const got = lib.getCookies('lanzou')
  return got.phpdisk_info === 'zzz'
})())

// 清理（只清临时目录；YUNX_DIR 指向 TMP，真实 cookie 罐不受影响）
rmSync(TMP, { recursive: true, force: true })

let failed = 0
for (const c of checks) {
  if (!c.ok) failed += 1
  console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `  ${c.detail}` : ''}`)
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
if (failed) process.exit(1)
