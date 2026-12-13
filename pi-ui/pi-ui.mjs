#!/usr/bin/env node
/**
 * pi-ui —— 给 Pi 的 RPC 模式套一个看得懂的界面。
 *
 * Pi 自己的 TUI 不告诉你它在想什么、在跑哪个工具、为什么停了。
 * 这个客户端起一个 `pi --mode rpc` 子进程，读它的事件流，画成：
 *
 *   状态行：空闲 / 思考中 / 跑工具 / 已中断，带计时和 token
 *   内容区：你说的话、思考块（思考完自动折叠）、工具卡片、提示
 *   输入行 + 快捷键提示
 *
 * 用法：
 *   node pi-ui.mjs                 # 起 pi --mode rpc
 *   node pi-ui.mjs --cwd D:\proj   # 指定工作目录
 *   node pi-ui.mjs --cmd pi.cmd    # 指定可执行文件（Windows 常见）
 *   node pi-ui.mjs --mock          # 不连真 Pi，用假事件流自测界面
 */
import { PiRpc } from './lib/rpc.mjs'
import { ViewState } from './lib/state.mjs'
import { Screen } from './lib/render.mjs'
import { buildFrame } from './lib/layout.mjs'

// ── 参数 ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const opt = { cwd: undefined, cmd: process.env.PI_CMD, mock: false, extra: [] }
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--cwd') opt.cwd = argv[++i]
  else if (a === '--cmd') opt.cmd = argv[++i]
  else if (a === '--mock') opt.mock = true
  else if (a === '--help' || a === '-h') {
    console.log(`pi-ui —— Pi 的可视化终端客户端

  --cwd <dir>    工作目录（透传给 pi）
  --cmd <exe>    pi 可执行文件，默认 pi；Windows 上常需 pi.cmd
  --mock         用内置假事件流自测界面，不连真 Pi

快捷键：
  Enter   发送          Ctrl+C  中断 / 空闲时退出
  Esc     清队列并中断   Ctrl+T  折叠或展开全部思考
  ↑ ↓     滚动内容        Ctrl+L  重绘
  Ctrl+U  清空输入        Ctrl+G  统计面板
  Ctrl+Q  退出`)
    process.exit(0)
  } else opt.extra.push(a)
}

// ── 状态 ─────────────────────────────────────────────────────────────────────
const state = new ViewState()
const screen = new Screen()
let input = ''
let cursor = 0
let hint = ''
let hintUntil = 0
let quitting = false
let spinIdx = 0
let timer = null
let rpc = null
let showStats = false

const setHint = (t) => { hint = t; hintUntil = Date.now() + 2500 }

// ── 刷新 ─────────────────────────────────────────────────────────────────────
function tick() {
  if (quitting) return
  const { cols, rows } = screen.size
  spinIdx++
  const { frame, caretRow, caretCol } = buildFrame({
    state, cols, rows, input, cursor, hint, hintUntil, spinIdx, showStats,
  })
  screen.draw(frame)
  screen.placeCursor(caretRow, caretCol)
}

// ── 统计 ─────────────────────────────────────────────────────────────────────
/**
 * 拉会话级统计填到 state.session。
 *
 * 为什么单独拉而不是从事件里攒：get_session_stats 给的是**跨整个会话**的
 * 累计值（含压缩、分支摘要、工具内部调用），事件流里的 usage 只是当前这条
 * 消息的。两者不是一回事，缓存命中率必须看前者才准。
 */
function refreshStats() {
  if (!rpc) return
  rpc.send({ type: 'get_session_stats' })
    .then((res) => { state.takeSessionStats(res.data); tick() })
    .catch(() => {})
}

// ── 交互 ─────────────────────────────────────────────────────────────────────
function submit() {
  const text = input.trim()
  if (!text) return
  input = ''
  cursor = 0
  state.addUser(text)
  state.scroll = 0

  const busy = !['idle', 'aborted', 'error'].includes(state.status)
  if (!busy) {
    rpc.send({ type: 'prompt', message: text })
      .then((res) => {
        const d = res.data?.disposition
        if (d === 'handled') setHint('已被扩展处理，不会启动 agent 运行')
        else if (d === 'queued') setHint('已排队')
      })
      .catch((e) => state.notice(`发送失败：${e.message}`, 'error'))
  } else {
    // 正在跑：按 steer 插队，比直接报错友好
    rpc.send({ type: 'steer', message: text })
      .then(() => setHint('已插队，当前回合结束后生效'))
      .catch((e) => state.notice(`插队失败：${e.message}`, 'error'))
  }
  tick()
}

function doAbort(clearFirst) {
  if (clearFirst) rpc.fire({ type: 'clear_queue' })
  rpc.fire({ type: 'abort' })
  setHint('已请求中断')
}

async function quit(code = 0) {
  if (quitting) return
  quitting = true
  clearInterval(timer)
  screen.stop()
  if (rpc && !rpc.closed) {
    try { await rpc.stop({ graceMs: 1500 }) } catch {}
  }
  process.exit(code)
}

function onKey(str, key) {
  if (key?.ctrl && key.name === 'c') {
    if (['idle', 'aborted', 'error'].includes(state.status)) quit(0)
    else doAbort(false)
    return
  }
  if (key?.ctrl && key.name === 'q') return void quit(0)
  if (key?.ctrl && key.name === 'l') { screen.invalidate(); return void tick() }
  if (key?.ctrl && key.name === 't') {
    const anyCollapsed = state.toggleAllThinking()
    setHint(anyCollapsed ? '已展开全部思考' : '已收起全部思考')
    return void tick()
  }
  if (key?.ctrl && key.name === 'u') { input = ''; cursor = 0; return void tick() }
  if (key?.ctrl && key.name === 'g') {
    showStats = !showStats
    if (showStats) refreshStats()
    return void tick()
  }
  if (key?.name === 'escape') { doAbort(true); return void tick() }
  if (key?.name === 'return' || key?.name === 'enter') return void submit()

  if (key?.name === 'backspace') {
    if (cursor > 0) {
      const chars = [...input]
      chars.splice(cursor - 1, 1)
      input = chars.join('')
      cursor--
    }
    return void tick()
  }
  if (key?.name === 'delete') {
    const chars = [...input]
    if (cursor < chars.length) { chars.splice(cursor, 1); input = chars.join('') }
    return void tick()
  }
  if (key?.name === 'left') { cursor = Math.max(0, cursor - 1); return void tick() }
  if (key?.name === 'right') { cursor = Math.min([...input].length, cursor + 1); return void tick() }
  if (key?.name === 'home' || (key?.ctrl && key.name === 'a')) { cursor = 0; return void tick() }
  if (key?.name === 'end' || (key?.ctrl && key.name === 'e')) { cursor = [...input].length; return void tick() }
  if (key?.name === 'up') { state.scroll++; return void tick() }
  if (key?.name === 'down') { state.scroll = Math.max(0, state.scroll - 1); return void tick() }
  if (key?.name === 'pageup') { state.scroll += Math.max(1, screen.size.rows - 8); return void tick() }
  if (key?.name === 'pagedown') {
    state.scroll = Math.max(0, state.scroll - (screen.size.rows - 8))
    return void tick()
  }

  // 普通字符。统计面板下不接收 —— 输入框被挡住，打进去看不见，容易误发。
  if (showStats) {
    if (key?.name === 'escape') { showStats = false; return void tick() }
    return
  }
  if (str && !key?.ctrl && !key?.meta) {
    const chars = [...input]
    chars.splice(cursor, 0, str)
    input = chars.join('')
    cursor += [...str].length
    state.scroll = 0
    tick()
  }
}

// ── 启动 ─────────────────────────────────────────────────────────────────────
async function boot() {
  screen.start()

  if (opt.mock) {
    const { startMock } = await import('./mock/mock-pi.mjs')
    rpc = startMock({
      onRecord: (rec) => {
        if (rec.type === 'response') return
        const h = state.handle(rec)
        if (h) setHint(h)
        // 一轮结束才刷新统计 —— 每轮都拉一次，足够新又不费
        if (rec.type === 'agent_settled') refreshStats()
      },
      onSend: (cmd) => { if (cmd.type === 'prompt') state.addUser(cmd.message) },
    })
  } else {
    rpc = new PiRpc({
      command: opt.cmd,
      args: ['--mode', 'rpc', ...opt.extra],
      cwd: opt.cwd,
      onRecord: (rec) => {
        if (rec.type === 'response') {
          if (!rec.success && rec.command !== 'abort') {
            state.notice(`命令 ${rec.command} 失败：${rec.error || ''}`, 'error')
          }
          return
        }
        const h = state.handle(rec)
        if (h) setHint(h)
        // 一轮结束才刷新统计 —— 每轮都拉一次，足够新又不费
        if (rec.type === 'agent_settled') refreshStats()
      },
      onStderr: (t) => {
        const s = String(t).trim()
        if (s) state.notice(s.slice(0, 300), 'warn')
      },
      onExit: (code, sig) => {
        state.notice(`Pi 进程退出（code=${code} signal=${sig}）`, 'error')
        state.setStatus('error')
      },
    })
    rpc.start()

    // 拉一次初始状态，把模型名填到状态行
    rpc.send({ type: 'get_state' }).then((res) => {
      const d = res.data || {}
      state.model = d.model?.id || d.model?.name || ''
      state.thinkingLevel = d.thinkingLevel || ''
      tick()
    }).catch(() => {})

    // 会话统计：token 明细、缓存读写量、上下文占用都在这。
    // 只在启动和每轮结束时拉 —— 它每次都全量算，调用太勤会拖慢。
    refreshStats()
  }

  process.stdin.setRawMode?.(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  const readline = await import('node:readline')
  readline.emitKeypressEvents(process.stdin)
  process.stdin.on('keypress', onKey)

  screen.out.on?.('resize', () => { screen.invalidate(); tick() })
  process.on('SIGINT', () => quit(0))
  process.on('SIGTERM', () => quit(0))
  process.on('uncaughtException', (e) => {
    try { screen.stop() } catch {}
    console.error('pi-ui 崩溃：', e)
    process.exit(1)
  })

  timer = setInterval(tick, 120)
  tick()
  setHint('已连接。输入问题回车发送。')
}

boot()
