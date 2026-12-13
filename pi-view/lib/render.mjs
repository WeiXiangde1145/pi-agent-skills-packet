/**
 * lib/render.mjs —— 差分渲染器。
 *
 * 只做一件事：给一份「这一帧该显示哪些行」，和上一帧比，只重画变了的行。
 * 全屏重绘在 Windows 的 conhost 上会闪，差分基本看不出来。
 *
 * 所有字符都按显示宽度算（中日韩占 2 列），否则中文一多整行就错位。
 */

const ESC = '\x1b['
const C = {
  reset: `${ESC}0m`,
  dim: `${ESC}2m`,
  bold: `${ESC}1m`,
  red: `${ESC}31m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  gray: `${ESC}90m`,
}

/** 中日韩等宽字符区间，用来算显示宽度。 */
function isWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

export function strWidth(s) {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue // 零宽
    if (cp < 32) continue
    w += isWide(cp) ? 2 : 1
  }
  return w
}

/** 按显示宽度截断，超长补省略号。 */
export function clip(s, width) {
  if (strWidth(s) <= width) return s
  let out = ''
  let w = 0
  for (const ch of s) {
    const cw = isWide(ch.codePointAt(0)) ? 2 : 1
    if (w + cw > width - 1) break
    out += ch
    w += cw
  }
  return out + '…'
}

/** 按显示宽度硬折行。 */
export function wrap(s, width) {
  const lines = []
  for (const raw of String(s).split('\n')) {
    if (raw === '') { lines.push(''); continue }
    let cur = ''
    let w = 0
    for (const ch of raw) {
      const cw = isWide(ch.codePointAt(0)) ? 2 : 1
      if (w + cw > width) { lines.push(cur); cur = ''; w = 0 }
      cur += ch
      w += cw
    }
    lines.push(cur)
  }
  return lines
}

export class Screen {
  constructor(out = process.stdout) {
    this.out = out
    this.prev = []
    this.started = false
  }

  get size() {
    const cols = this.out.columns || 80
    const rows = this.out.rows || 24
    return { cols, rows }
  }

  start() {
    if (this.started) return
    this.started = true
    this.out.write(`${ESC}?25l`)       // 藏光标
    this.out.write(`${ESC}2J`)          // 清屏
    this.out.write(`${ESC}H`)           // 归位
  }

  stop() {
    if (!this.started) return
    this.started = false
    this.out.write(`${ESC}?25h`)       // 还光标
    this.out.write(`${ESC}0m`)
    this.out.write('\n')
  }

  /**
   * 画一帧。lines 是纯文本行（可以带 ANSI 颜色），长度应为终端行数。
   * 只重画和上一帧不同的行。
   */
  draw(lines) {
    const { rows } = this.size
    const frame = lines.slice(0, rows)
    while (frame.length < rows) frame.push('')

    let buf = ''
    for (let i = 0; i < frame.length; i++) {
      if (frame[i] === this.prev[i]) continue
      buf += `${ESC}${i + 1};1H`      // 定位到第 i+1 行第 1 列
      buf += `${ESC}2K`               // 清整行
      buf += frame[i]
    }
    if (buf) this.out.write(buf)
    this.prev = frame
  }

  /** 强制下一帧全量重画（窗口尺寸变了、或者用户按了 Ctrl+L）。 */
  invalidate() {
    this.prev = []
  }

  /** 把光标放到输入行的指定列。 */
  placeCursor(row, col) {
    this.out.write(`${ESC}${row};${col}H${ESC}?25h`)
  }

  hideCursor() {
    this.out.write(`${ESC}?25l`)
  }
}

/** 一行的着色小工具：pad 到指定宽度再上色，避免颜色码参与宽度计算。 */
export function paint(text, color, width) {
  const pad = width != null ? Math.max(0, width - strWidth(text)) : 0
  const body = text + ' '.repeat(pad)
  return color ? color + body + C.reset : body
}

export { C }
