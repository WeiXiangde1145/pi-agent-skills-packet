/**
 * test/cua-guard-probe.mjs —— 不开 Pi，验证 cua-guard 的四种 mode 行为。
 *
 * 为什么要测：这道闸默认是「不拦」，那它到底还拦不拦得住，就只能靠
 * 把三种行为逐个跑一遍来证明 —— 否则「我关掉了弹窗」和「我把整个扩展删了」
 * 在表面上没有区别。
 *
 *   node test/cua-guard-probe.mjs
 *
 * 不需要 TypeScript：扩展读的是 node 内置模块 + 类型注解，这里用一个
 * 极简的 .ts 去注解的加载器直接跑源码。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(path.dirname(HERE), 'extension', 'cua-guard.ts')

/** 把 TS 的类型注解剥掉，只留能跑的 JS。够用就行，不做完整转译。 */
function stripTypes(code) {
  return code
    // 顶层 type 别名整行删（单行形式）
    .replace(/^\s*(?:export\s+)?type\s+[A-Za-z_$][\w$]*\s*=\s*[^\n]+$/gm, '')
    // import type ... 整行删
    .replace(/^import\s+type\s+\{[^}]*\}\s+from\s+['"][^'"]+['"]\s*;?\s*$/gm, '')
    // 普通 import { a, b } from 'x' -> const { a, b } = require('x')
    .replace(/^import\s+\{([^}]*)\}\s+from\s+(['"][^'"]+['"])\s*;?\s*$/gm, 'const {$1} = require($2)')
    // 默认导入：import foo from 'x' -> const foo = require('x')
    .replace(/^import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"][^'"]+['"])\s*;?\s*$/gm, 'const $1 = require($2)')
    // 声明里的类型注解：`let x: Foo =` / `const y: Bar | null =`
    .replace(/\b(let|const|var)\s+([A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$<>, |&\[\]]*\s*=/g, '$1 $2 =')
    // 函数参数注解（允许多参数：逐个去掉 `name: Type`）
    .replace(/([,(]\s*)([A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$<>,\s|&\[\]]*?\s*(?=[,)])/g, '$1$2')
    // 返回类型
    .replace(/\)\s*:\s*[A-Za-z_$][\w$<>, |&\[\]]*\s*\{/g, ') {')
    // 数组/对象字面量的 `as Record<...>` 之类
    .replace(/\s+as\s+[A-Za-z_$][\w$<>, |&\[\]]*/g, '')
}

const raw = readFileSync(SRC, 'utf8')
const js = stripTypes(raw).replace(/export\s+default\s+function/, 'module.exports = function')

// ── 造一个假 Pi ───────────────────────────────────────────────────────────────

function makePi() {
  const handlers = new Map()
  return {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
      return () => {}
    },
    async fire(name, event, ctx) {
      for (const fn of handlers.get(name) ?? []) {
        const r = await fn(event, ctx)
        if (r !== undefined) return r
      }
      return undefined
    },
  }
}

function makeCtx({ hasUI = true, answer } = {}) {
  const calls = []
  const ctx = {
    hasUI,
    cwd: process.cwd(),
    ui: {
      async select(title, options) {
        calls.push({ kind: 'select', title, options })
        return answer
      },
      async confirm(title, message) {
        calls.push({ kind: 'confirm', title, message })
        return answer === true
      },
      notify(msg) {
        calls.push({ kind: 'notify', msg })
      },
    },
  }
  return { ctx, calls }
}

// ── 加载扩展 ─────────────────────────────────────────────────────────────────

const sandbox = {
  module: { exports: {} },
  require: (id) => {
    if (id === 'node:fs') return { readFileSync, existsSync: () => false }
    if (id === 'node:path') return path
    if (id === 'node:os') return { homedir: () => '/nonexistent-home-for-test' }
    throw new Error(`unexpected require: ${id}`)
  },
  // 用真实 process —— 测试靠改 process.env.PI_CUA_GUARD 来切模式，
  // 扩展读的必须是同一个对象，否则测了个寂寞。
  process,
  console,
}
sandbox.exports = sandbox.module.exports
const context = createContext(sandbox)
runInContext(js, context)
const factory = sandbox.module.exports

// ── 跑场景 ───────────────────────────────────────────────────────────────────

const results = []
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra })
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`)
}

async function scenario(mode, toolName, { hasUI = true, answer } = {}) {
  // 每个场景重建扩展实例（扩展自己就是单例状态）
  const pi = makePi()
  const prev = process.env.PI_CUA_GUARD
  if (mode === null) delete process.env.PI_CUA_GUARD
  else process.env.PI_CUA_GUARD = mode

  factory(pi)
  const { ctx, calls } = makeCtx({ hasUI, answer })
  await pi.fire('session_start', { type: 'session_start', reason: 'startup' }, ctx)
  const r = await pi.fire('tool_call', { toolName, input: { x: 10, y: 20 } }, ctx)
  if (prev === undefined) delete process.env.PI_CUA_GUARD
  else process.env.PI_CUA_GUARD = prev
  return { r, calls }
}

console.log('cua-guard 行为验证\n')

// 1. 默认（没有任何设置）：放行，不弹窗
{
  const { r, calls } = await scenario(null, 'cua_click')
  check('默认不放行拦截', r === undefined, JSON.stringify(r ?? 'undefined'))
  check('默认不弹窗', calls.length === 0, `调用 ${calls.length} 次`)
}

// 2. off 显式：同上
{
  const { r, calls } = await scenario('off', 'cua_type')
  check('off 放行', r === undefined)
  check('off 不弹窗', calls.length === 0)
}

// 3. block：一律拒
{
  const { r, calls } = await scenario('block', 'cua_click')
  check('block 拦住', r?.block === true, r?.reason ?? '')
  check('block 不弹窗', calls.length === 0)
}

// 4. ask + 用户同意
{
  const { r, calls } = await scenario('ask', 'cua_click', { answer: true })
  check('ask 同意后放行', r === undefined, JSON.stringify(r ?? 'undefined'))
  check('ask 弹了 confirm', calls.some((c) => c.kind === 'confirm'))
}

// 5. ask + 用户拒绝
{
  const { r, calls } = await scenario('ask', 'cua_click', { answer: false })
  check('ask 拒绝后拦住', r?.block === true)
  check('ask 弹了 confirm', calls.some((c) => c.kind === 'confirm'))
}

// 6. session + 选「本会话全部允许」
{
  const pi = makePi()
  process.env.PI_CUA_GUARD = 'session'
  factory(pi)
  const { ctx, calls } = makeCtx({ answer: '本会话全部允许（不再询问）' })
  await pi.fire('session_start', { type: 'session_start', reason: 'startup' }, ctx)
  const r1 = await pi.fire('tool_call', { toolName: 'cua_click', input: {} }, ctx)
  const r2 = await pi.fire('tool_call', { toolName: 'cua_key', input: {} }, ctx)
  delete process.env.PI_CUA_GUARD
  check('session 第一次放行', r1 === undefined)
  check('session 之后不再问', r2 === undefined && calls.filter((c) => c.kind === 'select').length === 1,
    `问过 ${calls.filter((c) => c.kind === 'select').length} 次`)
}

// 7. 无 UI：off 下照样放行（默认关就不该管界面在不在）
{
  const { r } = await scenario('off', 'cua_click', { hasUI: false })
  check('off 无 UI 也放行', r === undefined)
}

// 8. 无 UI + ask：只能拒
{
  const { r } = await scenario('ask', 'cua_click', { hasUI: false })
  check('ask 无 UI 时拒绝', r?.block === true)
}

// 9. 不在名单里的 cua 工具（cua_windows）：任何 mode 都不拦
for (const m of ['ask', 'session', 'block']) {
  const { r, calls } = await scenario(m, 'cua_windows', { answer: true })
  check(`${m} 下 cua_windows 不拦`, r === undefined && calls.length === 0)
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

const bad = results.filter((r) => !r.ok)
console.log(`\n${results.length - bad.length}/${results.length} 通过`)
process.exit(bad.length ? 1 : 0)
