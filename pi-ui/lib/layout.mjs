/**
 * lib/layout.mjs —— 把状态变成「整屏该显示哪些行」。
 *
 * 从 pi-ui.mjs 里抽出来的，为的是能离线测试：给一份状态，拿一份帧，
 * 不用开终端。渲染器只管怎么画，这里只管画什么。
 */
import { C, clip, wrap, strWidth, paint } from './render.mjs'
import { fmtNum, fmtDur } from './state.mjs'

const TOOL_MARK = { running: '*', pending: '·', ok: '+', error: '!', aborted: 'x' }
const SPIN = ['|', '/', '-', '\\']

function toolArg(b) {
  const a = b.args
  if (!a || typeof a !== 'object') return ''
  const v = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.query ?? a.url
    ?? Object.values(a).find((x) => typeof x === 'string')
  return typeof v === 'string' ? clip(v.replace(/\s+/g, ' '), 40) : ''
}

export function blockLines(b, width) {
  const out = []
  switch (b.kind) {
    case 'user': {
      const ls = wrap(b.text, width - 2)
      out.push(paint('> ' + ls[0], C.cyan, width))
      for (let i = 1; i < ls.length; i++) out.push(paint('  ' + ls[i], C.cyan, width))
      break
    }
    case 'text':
      for (const l of wrap(b.text, width)) out.push(paint(l, null, width))
      break

    case 'thinking': {
      const dur = b.done
        ? fmtDur((b.endAt || Date.now()) - b.startAt)
        : fmtDur(Date.now() - b.startAt)
      const mark = b.expanded ? 'v' : '>'
      out.push(paint(`  ${mark} 思考 ${dur}${b.done ? '' : ' …'}`, C.gray, width))
      if (b.expanded) {
        for (const l of wrap(b.text, width - 4)) out.push(paint('    ' + l, C.gray, width))
      }
      break
    }

    case 'tool': {
      const mark = TOOL_MARK[b.status] || '?'
      const arg = toolArg(b)
      const tail =
        b.status === 'running' ? ' …'
        : b.status === 'ok' ? `  [ok ${fmtDur(b.durationMs ?? 0)}]`
        : b.status === 'error' ? '  [失败]'
        : b.status === 'aborted' ? '  [中断]'
        : ''
      const color = b.status === 'error' ? C.red
        : b.status === 'running' ? C.yellow
        : b.status === 'aborted' ? C.gray : C.green
      out.push(paint(clip(`  ${mark} ${b.name}${arg ? ': ' + arg : ''}${tail}`, width), color, width))
      if (b.output && (b.status === 'running' || b.status === 'error')) {
        const lines = String(b.output).trimEnd().split('\n')
        const shown = lines.slice(-4)
        for (const l of shown) {
          for (const w of wrap(l, width - 6)) out.push(paint('    ' + w, C.dim, width))
        }
        if (lines.length > shown.length) {
          out.push(paint(`    … 还有 ${lines.length - shown.length} 行`, C.dim, width))
        }
      }
      break
    }

    case 'notice': {
      const color = b.level === 'error' ? C.red : b.level === 'warn' ? C.yellow : C.dim
      for (const l of wrap('- ' + b.text, width)) out.push(paint(l, color, width))
      break
    }
    default:
      break
  }
  return out
}

export function statusLine(state, width, spinIdx = 0) {
  const el = fmtDur(Date.now() - state.statusSince)
  let label, color
  switch (state.status) {
    case 'idle': label = '空闲'; color = C.green; break
    case 'thinking': label = `思考中 ${el}`; color = C.yellow; break
    case 'streaming': label = '输出中'; color = C.cyan; break
    case 'tool': label = `执行工具 ${el}`; color = C.magenta; break
    case 'compacting': label = '压缩上下文'; color = C.yellow; break
    case 'aborted': label = '已中断'; color = C.gray; break
    case 'error': label = '出错'; color = C.red; break
    default: label = state.status; color = C.dim
  }
  const spinning = ['thinking', 'streaming', 'tool', 'compacting'].includes(state.status)
  const spin = spinning ? SPIN[spinIdx % SPIN.length] + ' ' : ''
  const left = ` ${spin}${label} `

  // 顺序即优先级：右边放不下时从末尾丢，所以动态信息在前、静态信息在后
  const bits = []
  if (state.toolsRunning) bits.push(`${state.toolsRunning} 工具在跑`)
  const qn = state.queue.steering.length + state.queue.followUp.length
  if (qn) bits.push(`队列 ${qn}`)
  // token 明细：in / out 分开，比一个总数有用得多 ——
  // 「out 很少但 in 很大」和「out 很大」是两种完全不同的情况。
  const u = state.usage
  if (u.input) bits.push(`in ${fmtNum(u.input)}`)
  if (u.output) bits.push(`out ${fmtNum(u.output)}`)
  // 缓存命中率：cacheRead 是被复用的部分，不重复计费
  const hit = state.cacheHitRate
  if (hit != null && hit > 0) bits.push(`cache ${(hit * 100).toFixed(0)}%`)
  // 上下文占用：优先用 get_session_stats 的估算，那才是压缩判据用的数。
  const cu = state.session?.contextUsage
  if (cu?.tokens != null && cu?.contextWindow) {
    const pct = cu.percent != null ? cu.percent : (cu.tokens / cu.contextWindow) * 100
    bits.push(`ctx ${Math.round(pct)}%`)
  }
  if (u.cost) bits.push(`$${u.cost.toFixed(3)}`)
  // think / model 放最后：它们是静态的，看一次就记住；
  // 而 in/out/cache/ctx 每轮都在变，挤掉哪个都不该先挤它们。
  if (state.thinkingLevel) bits.push(`think:${state.thinkingLevel}`)
  if (state.model) bits.push(shortModel(state.model))

  const lw = strWidth(left)
  const room = width - lw - 1
  // 放不下就整块丢弃最右的统计项，别留半截「1 …」这种东西
  let parts = [...bits]
  while (parts.length && strWidth(parts.join(' · ')) > room) parts.pop()
  const right = parts.length ? parts.join(' · ') + ' ' : ''
  const rw = strWidth(right)
  const gap = Math.max(0, width - lw - rw)
  return paint(left, color + C.bold, lw) + ' '.repeat(gap) + paint(right, C.dim, rw)
}

/**
 * @returns {{frame: string[], caretRow: number, caretCol: number}}
 */
export function buildFrame({ state, cols, rows, input, cursor, hint, hintUntil, spinIdx = 0, showStats = false }) {
  const width = Math.max(20, cols - 1)
  const bodyH = Math.max(3, rows - 5)

  const body = []
  if (showStats) {
    // 统计面板占满正文区：对话内容这时候不看了，Ctrl+G 再按一次回去。
    body.push(...statsLines(state, width))
  } else {
    for (const b of state.blocks) body.push(...blockLines(b, width))
  }

  let view
  if (showStats) {
    // 统计面板从顶部开始读，不跟随对话的"贴底"滚动逻辑 ——
    // 它是一页表格，第一行（标题）丢了就看不明白后面在说啥。
    view = body.slice(0, bodyH)
    while (view.length < bodyH) view.push(paint('', null, width))
  } else {
    const maxScroll = Math.max(0, body.length - bodyH)
    if (state.scroll > maxScroll) state.scroll = maxScroll
    const start = Math.max(0, body.length - bodyH - state.scroll)
    view = body.slice(start, start + bodyH)
    if (body.length >= bodyH) {
      // 内容超过一屏：贴底，缺的补在上面
      while (view.length < bodyH) view.unshift(paint('', null, width))
    } else {
      // 内容不足一屏：顶部对齐，别把对话挤到底下
      while (view.length < bodyH) view.push(paint('', null, width))
    }
  }

  const sep = paint('-'.repeat(width), C.dim, width)

  // 输入超宽时只显示尾部，保证光标可见
  const prompt = '> '
  const avail = width - strWidth(prompt)
  let shown = input
  let caret = cursor
  if (strWidth(shown) > avail) {
    const chars = [...shown]
    let drop = 0
    while (drop < chars.length && strWidth(chars.slice(drop).join('')) > avail) drop++
    shown = chars.slice(drop).join('')
    caret = Math.max(0, cursor - drop)
  }
  const inputLine = paint(prompt, C.green) + shown

  const keys = hint && Date.now() < hintUntil
    ? hint
    : (showStats
        ? 'Ctrl+G 返回对话   Ctrl+Q 退出'
        : 'Enter 发送  Ctrl+C 中断  Esc 中断+清队列  Ctrl+T 折叠思考  Ctrl+G 统计  Ctrl+Q 退出')
  const hintLine = paint(clip(keys, width), C.dim, width)

  const frame = [statusLine(state, width, spinIdx), sep, ...view, sep, inputLine, hintLine]

  const caretCol = Math.min(width, strWidth(prompt) + strWidth([...shown].slice(0, caret).join('')))
  return { frame, caretRow: rows - 1, caretCol: caretCol + 1 }
}

/**
 * 统计面板。把 pi 能给的数全摊开。
 *
 * 为什么值得单开一屏：状态行只有一行，塞不下「缓存命中率 + 输入输出分开 +
 * 上下文占用 + 费用明细」。而这些恰恰是判断「这轮为什么贵」的关键 ——
 * 缓存没命中时 input 会暴涨，光看 totalTokens 看不出原因。
 */
export function statsLines(state, width) {
  const u = state.usage
  const s = state.session
  const rows = []

  const head = (t) => rows.push(paint(clip('  ' + t, width), C.bold, width))
  // 按**显示宽度**补空格，不能用 padEnd —— 中文占两列，
  // padEnd 按字符数算，中英混排时右边那列会对不齐。
  const kw = 14
  const kv = (k, v, note) => {
    const padTo = Math.max(0, kw - strWidth(k))
    const line = '    ' + k + ' '.repeat(padTo) + '  ' + String(v) + (note ? '   ' + note : '')
    rows.push(paint(clip(line, width), null, width))
  }
  const blank = () => rows.push(paint('', null, width))

  head('本轮用量（当前这条助手消息）')
  kv('输入', fmtNum(u.input) + ' tok')
  kv('输出', fmtNum(u.output) + ' tok' + (u.reasoning ? `（含思考 ${fmtNum(u.reasoning)}）` : ''))
  kv('缓存读', fmtNum(u.cacheRead) + ' tok', '复用，便宜')
  kv('缓存写', fmtNum(u.cacheWrite) + ' tok', '写进缓存，通常更贵')
  const hit = state.cacheHitRate
  kv('缓存命中率', hit == null ? '—' : (hit * 100).toFixed(1) + '%',
     hit == null ? '' : hit >= 0.8 ? '很好' : hit >= 0.5 ? '一般' : '偏低，prompt 可能在变')
  kv('合计', fmtNum(u.totalTokens) + ' tok')
  kv('费用', '$' + (u.cost || 0).toFixed(4))
  kv('  其中输入', '$' + (u.costDetail?.input || 0).toFixed(4))
  kv('  其中输出', '$' + (u.costDetail?.output || 0).toFixed(4))
  kv('  其中缓存读', '$' + (u.costDetail?.cacheRead || 0).toFixed(4))
  kv('  其中缓存写', '$' + (u.costDetail?.cacheWrite || 0).toFixed(4))

  blank()
  head('整个会话（含压缩、分支摘要、工具内部调用）')
  if (!s) {
    kv('状态', '还没拉到')
  } else {
    if (s.tokens) {
      kv('输入', fmtNum(s.tokens.input) + ' tok')
      kv('输出', fmtNum(s.tokens.output) + ' tok')
      kv('缓存读', fmtNum(s.tokens.cacheRead) + ' tok')
      kv('缓存写', fmtNum(s.tokens.cacheWrite) + ' tok')
      kv('合计', fmtNum(s.tokens.total) + ' tok')
    }
    if (s.cost != null) kv('累计费用', '$' + s.cost.toFixed(4))
    if (s.userMessages != null) {
      kv('消息', `你 ${s.userMessages} · 助手 ${s.assistantMessages} · 工具 ${s.toolCalls}`)
    }
  }

  blank()
  head('上下文窗口')
  const cu = s?.contextUsage
  if (cu?.tokens != null && cu?.contextWindow) {
    const pct = cu.percent != null ? cu.percent : (cu.tokens / cu.contextWindow) * 100
    kv('已占用', `${fmtNum(cu.tokens)} / ${fmtNum(cu.contextWindow)}（${pct.toFixed(1)}%）`)
    // 简易进度条：一眼看出离压缩还有多远
    const barW = Math.max(10, Math.min(40, width - 24))
    const filled = Math.round((Math.min(100, pct) / 100) * barW)
    const bar = '█'.repeat(filled) + '░'.repeat(barW - filled)
    rows.push(paint('    ' + clip(bar, width - 4), pct >= 85 ? C.red : pct >= 60 ? C.yellow : C.green, width))
  } else {
    kv('已占用', '—（压缩后要等下一次回复才有准数）')
  }

  if (s?.sessionFile) {
    blank()
    head('会话')
    kv('ID', s.sessionId || '—')
    kv('文件', s.sessionFile)
  }

  return rows
}

/** `anthropic/claude-sonnet-4-5` → `claude-sonnet-4-5`，状态行放得下。 */
function shortModel(m) {
  const s = String(m)
  const i = s.lastIndexOf('/')
  return i >= 0 ? s.slice(i + 1) : s
}
