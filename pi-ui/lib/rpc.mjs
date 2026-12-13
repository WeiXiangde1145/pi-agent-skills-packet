/**
 * lib/rpc.mjs —— Pi RPC 子进程客户端。
 *
 * 只做三件事：起进程、写命令、把 stdout 的 JSONL 拆成记录分发出去。
 * 渲染和状态在别处，这里不掺和。
 *
 * 两个坑：
 *   1. 不能用 Node 的 readline —— 它把 U+2028 / U+2029 也当行边界，
 *      而这两个字符在 JSON 字符串里是合法的。必须自己按 LF 切。
 *   2. Windows 上 npm 装的 CLI 是 pi.cmd，直接 spawn('pi') 会 ENOENT，
 *      所以要走 shell。
 */
import { spawn } from 'node:child_process'

const isWin = process.platform === 'win32'

export class PiRpc {
  /**
   * @param {object} opts
   * @param {string} [opts.command]  Pi 可执行文件，默认 'pi'
   * @param {string[]} [opts.args]   额外参数，默认 ['--mode','rpc']
   * @param {string} [opts.cwd]
   * @param {(rec: object) => void} opts.onRecord   任何一条 stdout 记录
   * @param {(text: string) => void} [opts.onStderr] stderr 原文
   * @param {(code: number|null, signal: string|null) => void} [opts.onExit]
   */
  constructor(opts) {
    this.opts = opts
    this.nextId = 1
    this.pending = new Map()
    this.child = null
    this.buffer = ''
    this.closed = false
  }

  start() {
    const command = this.opts.command || 'pi'
    const args = this.opts.args || ['--mode', 'rpc']
    this.child = spawn(command, args, {
      cwd: this.opts.cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: isWin,        // Windows 下 pi.cmd 需要 shell 才能解析
      windowsHide: true,
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.#feed(chunk))

    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => this.opts.onStderr?.(chunk))

    this.child.on('error', (e) => {
      this.closed = true
      // 进程根本没起来，等在途的命令别干耗到超时
      for (const [, p] of this.pending) p.reject(new Error(`Pi 启动失败：${e?.message ?? e}`))
      this.pending.clear()
      this.opts.onStderr?.(`\n[启动失败] ${e?.message ?? e}\n` +
        (isWin ? '提示：Windows 上可能是找不到 pi.cmd，试试环境变量 PI_CMD=pi.cmd\n' : ''))
    })

    this.child.on('exit', (code, signal) => {
      this.closed = true
      for (const [, p] of this.pending) p.reject(new Error('Pi 进程已退出'))
      this.pending.clear()
      this.opts.onExit?.(code, signal)
    })

    return this
  }

  /** 按 LF 切记录。只剥行尾的 CR，不碰字符串内部的 U+2028/U+2029。 */
  #feed(chunk) {
    this.buffer += chunk
    let i
    while ((i = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, i)
      this.buffer = this.buffer.slice(i + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (!line) continue
      let rec
      try {
        rec = JSON.parse(line)
      } catch {
        // stdout 只该有 JSON，解析不了就丢给诊断，不要污染界面
        this.opts.onStderr?.(`[无法解析] ${line.slice(0, 200)}\n`)
        continue
      }
      this.#dispatch(rec)
    }
  }

  #dispatch(rec) {
    if (rec.type === 'response' && rec.id != null && this.pending.has(rec.id)) {
      const p = this.pending.get(rec.id)
      this.pending.delete(rec.id)
      if (rec.success) p.resolve(rec)
      else p.reject(new Error(rec.error || '命令失败'))
    }
    this.opts.onRecord?.(rec)
  }

  /**
   * 发一条命令并等它的 response。
   * 注意：response 只代表「命令被接受了」，不代表模型干完了 ——
   * 真正的完成信号是事件流里的 agent_settled。
   */
  send(command, { timeoutMs = 30_000 } = {}) {
    if (this.closed || !this.child) return Promise.reject(new Error('Pi 未启动'))
    const id = `c${this.nextId++}`
    const payload = { id, ...command }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`命令超时：${command.type}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      try {
        this.child.stdin.write(JSON.stringify(payload) + '\n')
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(e)
      }
    })
  }

  /** 不关心结果的命令（abort / clear_queue 这类）。 */
  fire(command) {
    if (this.closed || !this.child) return
    try {
      this.child.stdin.write(JSON.stringify({ id: `f${this.nextId++}`, ...command }) + '\n')
    } catch { /* 进程可能已经没了，忽略 */ }
  }

  /** 关 stdin 让 Pi 有序退出，给它时间收拾，超时才强杀。 */
  async stop({ graceMs = 3000 } = {}) {
    if (this.closed || !this.child) return
    try { this.child.stdin.end() } catch {}
    const child = this.child
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch {}
        setTimeout(() => { try { child.kill('SIGKILL') } catch {} resolve() }, 1000)
      }, graceMs)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
}
