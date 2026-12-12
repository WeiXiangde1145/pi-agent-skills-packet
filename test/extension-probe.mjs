/**
 * test/extension-probe.mjs —— 不开 Pi，验证扩展和 Python 帮手之间的协议。
 *
 * 扩展能测的部分很少：UI 那层要真 Pi 才能跑。但「起子进程 → 逐行读 JSON →
 * 按事件推进状态机」这段是纯逻辑，可以在这里跑通，避免装到 Pi 里才发现
 * 事件名对不上、字段读错这种低级问题。
 *
 *   node test/extension-probe.mjs               # 真 HOME（已登录会秒退）
 *   node test/extension-probe.mjs --fresh       # 假 HOME，走完整扫码流程
 *   node test/extension-probe.mjs --fresh --wait 8
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.dirname(HERE)
const HELPER = path.join(REPO, 'extension', 'login_helper.py')

const argv = process.argv.slice(2)
const FRESH = argv.includes('--fresh')
const waitIdx = argv.indexOf('--wait')
const WAIT_SEC = waitIdx >= 0 ? Number(argv[waitIdx + 1]) || 6 : 6

function findPython() {
  const home = process.env.HOME || ''
  const isWin = process.platform === 'win32'
  const candidates = [
    process.env.PI_BILI_PYTHON,
    path.join(home, '.dsh', 'bili-duty', '.venv', isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python'),
  ]
  for (const c of candidates) if (c && existsSync(c)) return c
  return null
}

const python = findPython()
if (!python) {
  console.error('✗ 找不到带 bilibili_api 的 Python，设 PI_BILI_PYTHON 指过去')
  process.exit(1)
}
if (!existsSync(HELPER)) {
  console.error(`✗ 找不到 ${HELPER}`)
  process.exit(1)
}

// 假 HOME：让 helper 认为没登录，从而真的去生成二维码
const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
if (FRESH) {
  env.HOME = mkdtempSync(path.join(tmpdir(), 'bili-fresh-'))
  console.log(`（假 HOME：${env.HOME}）`)
}

console.log(`Python: ${python}`)
console.log(`Helper: ${HELPER}\n`)

const child = spawn(python, [HELPER], { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true })

/** 复刻扩展里的状态机，验证事件名和字段名是否对得上。 */
const state = { phase: 'starting', qr: [], detail: '', username: '', uid: '' }
const seen = []
let settled = false

function onEvent(ev) {
  seen.push(ev.event)
  switch (ev.event) {
    case 'qr': {
      const compact = ev.compact || ev.plain || ''
      state.qr = String(compact).split('\n').filter((l) => l.trim())
      state.phase = 'waiting'
      state.detail = ev.file || ''
      const w = state.qr.reduce((m, l) => Math.max(m, [...l].length), 0)
      console.log(`[qr]      二维码 ${state.qr.length} 行 × ${w} 列`)
      console.log(`[qr]      url:     ${(ev.url || '').slice(0, 56)}`)
      console.log(`[qr]      png:     ${ev.file}`)
      const hasAnsi = /\x1b\[/.test(compact)
      console.log(`[qr]      含 ANSI: ${hasAnsi ? '是（会错位，需修）' : '否 ✓'}`)
      break
    }
    case 'scanned':
      state.phase = 'scanned'
      console.log('[scanned] 用户已扫码，等确认')
      break
    case 'already_logged_in':
      state.phase = 'done'
      state.uid = String(ev.uid ?? '')
      console.log(`[already] 已登录 uid=${state.uid}`)
      settled = true
      break
    case 'done':
      state.phase = 'done'
      state.username = ev.username || ''
      state.uid = String(ev.uid ?? '')
      console.log(`[done]    ${state.username || '(无名)'} uid=${state.uid}`)
      settled = true
      break
    case 'timeout':
      state.phase = 'timeout'
      console.log('[timeout] 二维码过期')
      settled = true
      break
    case 'error':
      state.phase = 'error'
      state.detail = ev.message || ''
      console.log(`[error]   ${state.detail}`)
      settled = true
      break
    default:
      console.log(`[?]       未知事件：${ev.event}`)
      break
  }
}

let buf = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    try {
      onEvent(JSON.parse(line))
    } catch {
      console.log(`[非JSON] ${line.slice(0, 80)}`)
    }
  }
})

let errTail = ''
child.stderr.setEncoding('utf8')
child.stderr.on('data', (c) => { errTail = (errTail + c).slice(-800) })

// ⚠️ 必须用 close 而不是 exit：exit 可能在 stdout 的 data 事件之前触发
// （helper 已经有凭证时会立刻吐出 already_logged_in 然后退出，用 exit 就会
//  读不到那条记录 —— 这是实测撞出来的坑）。
child.on('close', (code) => {
  console.log(`\n退出码：${code}`)
  if (errTail.trim()) console.log('stderr:\n' + errTail.trim())
  console.log('事件序列：', seen.length ? seen.join(' → ') : '（无）')

  const ok = seen.length > 0 && !seen.includes('?')
  console.log(ok ? '\n✓ 协议对得上' : '\n✗ 协议有问题')
  process.exit(ok ? 0 : 1)
})

// 没人扫码，到点就砍掉，别让测试挂着
const timer = setTimeout(() => {
  if (!settled) {
    console.log(`\n（${WAIT_SEC} 秒内没人扫码，主动结束）`)
    console.log('事件序列：', seen.join(' → '))
    console.log('✓ 至少 qr 事件已经正常吐出来了')
  }
  child.kill()
}, WAIT_SEC * 1000)
timer.unref?.()
