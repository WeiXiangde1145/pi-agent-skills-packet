/**
 * lib/layout.mjs —— 把状态变成「整屏该显示哪些行」。
 *
 * 从 pi-view.mjs 里抽出来的，为的是能离线测试：给一份状态，拿一份帧，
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
  if (state.usage.totalTokens) bits.push(`${fmtNum(state.usage.totalTokens)} tok`)
  if (state.usage.cost) bits.push(`$${state.usage.cost.toFixed(3)}`)
  if (state.thinkingLevel) bits.push(`think:${state.thinkingLevel}`)
  if (state.model) bits.push(state.model)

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
export function buildFrame({ state, cols, rows, input, cursor, hint, hintUntil, spinIdx = 0 }) {
  const width = Math.max(20, cols - 1)
  const bodyH = Math.max(3, rows - 5)

  const body = []
  for (const b of state.blocks) body.push(...blockLines(b, width))

  const maxScroll = Math.max(0, body.length - bodyH)
  if (state.scroll > maxScroll) state.scroll = maxScroll
  const start = Math.max(0, body.length - bodyH - state.scroll)
  const view = body.slice(start, start + bodyH)
  if (body.length >= bodyH) {
    // 内容超过一屏：贴底，缺的补在上面
    while (view.length < bodyH) view.unshift(paint('', null, width))
  } else {
    // 内容不足一屏：顶部对齐，别把对话挤到底下
    while (view.length < bodyH) view.push(paint('', null, width))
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
    : 'Enter 发送  Ctrl+C 中断  Esc 中断+清队列  Ctrl+T 折叠思考  Ctrl+Q 退出'
  const hintLine = paint(clip(keys, width), C.dim, width)

  const frame = [statusLine(state, width, spinIdx), sep, ...view, sep, inputLine, hintLine]

  const caretCol = Math.min(width, strWidth(prompt) + strWidth([...shown].slice(0, caret).join('')))
  return { frame, caretRow: rows - 1, caretCol: caretCol + 1 }
}
