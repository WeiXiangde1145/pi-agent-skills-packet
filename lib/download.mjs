/**
 * lib/download.mjs —— 自研 HTTP 下载引擎 + MCP 工具。
 *
 * 为什么不接 NeatDM / aria2 / curl 之类的现成下载器：
 *   为了下个文件去依赖一个 Windows GUI 应用太蠢了——它得开着、窗口会抢焦点、
 *   进度只能靠读它自己的 SQLite 猜、被墙了还没法换源。Node 自带 http/https
 *   就能把「链接 → 本地文件」这件事干得干干净净，而且服务本身就是 Node 进程，
 *   不用再拉第二个二进制。
 *
 * 引擎做到什么程度：
 *   · 跟随重定向（最多 10 跳），从 content-disposition / URL 抠文件名
 *   · Range 多段并发（默认 8 段，>2MB 且服务器支持才开）
 *   · 每段独立 .part 文件，失败重试 3 次，续传时跳过已下载的字节
 *   · 停滞检测（45s 无数据切段重试）+ 总超时
 *   · 可取消（AbortController 贯穿全链路）
 *   · 任务表在内存里，后台跑，用 download_status 追进度
 *
 * 关于 TLS：这台机器上装了 Steamcommunity302 之类的 MITM 代理，Node 默认只信
 * 自带的根证书，会报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY。所以把系统证书库
 * （Windows cert store）也并入 ca 数组——和 `node --use-system-ca` 等价，
 * 但不用让用户改启动参数。真不想信任何系统证书的话设 DL_INSECURE=1 反而更松。
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { createWriteStream, createReadStream, existsSync, mkdirSync, statSync, rmSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export const DEFAULT_DIR =
  process.env.DL_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '.', 'Downloads')

// ─────────────────────────────────────────────────────────────────────────────
// TLS：把系统根证书并进来（MITM 代理场景）
// ─────────────────────────────────────────────────────────────────────────────

let CA_BUNDLE = null
function caBundle() {
  if (CA_BUNDLE) return CA_BUNDLE
  const list = []
  try {
    for (const c of tls.rootCertificates || []) list.push(c)
    if (typeof tls.getCACertificates === 'function') {
      for (const c of tls.getCACertificates('system') || []) list.push(c)
      for (const c of tls.getCACertificates('default') || []) list.push(c)
    }
  } catch {}
  CA_BUNDLE = list.length ? [...new Set(list)] : undefined
  return CA_BUNDLE
}

function requestOptions(u) {
  const o = {}
  const ca = caBundle()
  if (ca) o.ca = ca
  if (process.env.DL_INSECURE === '1') o.rejectUnauthorized = false
  return o
}

// ─────────────────────────────────────────────────────────────────────────────
// 基础 HTTP
// ─────────────────────────────────────────────────────────────────────────────

/** 指数退避（800ms 起，封顶 5s）+ 抖动，别所有段同一毫秒一起重试。 */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
function backoffMs(retries) {
  const attempt = Math.max(0, 3 - retries)
  return Math.min(5000, 800 * 2 ** attempt) + Math.floor(Math.random() * 200)
}

function rawRequest(url, { method = 'GET', headers = {}, timeoutMs = 30000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request(
      u,
      {
        method,
        // accept-encoding: identity —— 下载要的是原始字节。服务器若自作主张 gzip，
        // Range 的字节区间就对不上，多段合并出来是坏的（NDM/aria2 也都这么发）。
        headers: { 'user-agent': UA, 'accept-encoding': 'identity', ...headers },
        signal,
        ...requestOptions(u),
      },
      (res) => resolve(res)
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error(`请求超时 ${timeoutMs}ms`)))
    req.setTimeout(timeoutMs)
    req.end()
  })
}

/** 跟随重定向，返回 { url, res }。 */
async function follow(url, opts = {}, maxHops = 10) {
  let cur = url
  for (let i = 0; i <= maxHops; i++) {
    const res = await rawRequest(cur, opts)
    const code = res.statusCode
    if (code >= 300 && code < 400 && res.headers.location) {
      res.resume()
      cur = new URL(res.headers.location, cur).toString()
      continue
    }
    return { url: cur, res }
  }
  throw new Error(`重定向超过 ${maxHops} 跳：${url}`)
}

/** 从 content-disposition / URL 抠文件名。 */
export function filenameFrom(url, headers = {}) {
  const cd = headers['content-disposition'] || ''
  let name = ''
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(cd)
  if (star) {
    try {
      name = decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, ''))
    } catch {
      name = star[1].trim()
    }
  }
  if (!name) {
    const plain = /filename\s*=\s*["']?([^"';]+)/i.exec(cd)
    if (plain) name = plain[1].trim()
  }
  if (!name) {
    try {
      const p = new URL(url).pathname
      name = decodeURIComponent(p.split('/').filter(Boolean).pop() || '')
    } catch {}
  }
  if (!name) name = 'download'
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 180)
}

/** 重名不覆盖时补 (n)。 */
function uniquePath(dir, name) {
  const p = path.join(dir, name)
  if (!existsSync(p)) return p
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 2; i < 9999; i++) {
    const cand = path.join(dir, `${stem}(${i})${ext}`)
    if (!existsSync(cand)) return cand
  }
  return path.join(dir, `${stem}(${randomUUID().slice(0, 8)})${ext}`)
}

/**
 * 只探测，不下载。返回最终 URL、大小、是否支持断点、文件名、类型。
 * headers：额外请求头（如网盘直链需要的 cookie / referer），会与 Range 合并。
 */
export async function probe(url, { timeoutMs = 30000, signal, headers: extraHeaders, retries = 2 } = {}) {
  let lastErr = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const { url: finalUrl, res } = await follow(url, {
        headers: { ...(extraHeaders || {}), Range: 'bytes=0-0' },
        timeoutMs,
        signal,
      })
      const h = res.headers
      const cr = h['content-range'] || ''
      const size = cr.includes('/') ? Number(cr.split('/')[1]) : Number(h['content-length']) || 0
      const acceptRanges = res.statusCode === 206 || /bytes/i.test(h['accept-ranges'] || '') || cr.startsWith('bytes')
      const info = {
        ok: res.statusCode >= 200 && res.statusCode < 400,
        status: res.statusCode,
        url: finalUrl,
        size,
        acceptRanges,
        filename: filenameFrom(finalUrl, h),
        mime: h['content-type'] || '',
        etag: h['etag'] || '',
        lastModified: h['last-modified'] || '',
      }
      res.destroy()
      return info
    } catch (e) {
      if (signal?.aborted) throw e
      lastErr = e
      if (attempt < retries) await sleep(backoffMs(retries - attempt))
    }
  }
  throw lastErr
}

// ─────────────────────────────────────────────────────────────────────────────
// 单段下载（含断点续传 + 重试）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 [start, end] 这段下到 file（追加写，已存在的部分自动续传）。signal 取消。
 *
 * 不在这里累计进度 —— 重试会重复计数（字节已经报过、但没真正落盘）。
 * 进度统一由 runTask 里定时 stat 分片文件算，那个数字永远是真的。
 *
 * needRange 很关键：多段模式下连第 0 段也必须带 Range 头。
 * 早先按 `start > 0` 判断要不要 Range，结果第 0 段拿到 200 全量响应，
 * 把整个文件灌进 part0，合并出来正好两倍大小。
 */
async function fetchSegment({ url, start, end, file, timeoutMs = 30000, signal, retries = 3, needRange = false, headers: extraHeaders }) {
  const existing = existsSync(file) ? statSync(file).size : 0
  const from = start + existing
  if (from > end) return

  const headers = { ...(extraHeaders || {}) }
  if (needRange || from > 0) headers.Range = `bytes=${from}-${end}`

  let res
  try {
    ;({ res } = await follow(url, { headers, timeoutMs, signal }))
  } catch (e) {
    if (retries > 0 && !signal?.aborted) {
      await sleep(backoffMs(retries))
      return fetchSegment({ url, start, end, file, timeoutMs, signal, retries: retries - 1, needRange, headers: extraHeaders })
    }
    throw e
  }

  const code = res.statusCode
  if (code !== 200 && code !== 206) {
    res.resume()
    if (retries > 0 && !signal?.aborted) {
      await sleep(backoffMs(retries))
      return fetchSegment({ url, start, end, file, timeoutMs, signal, retries: retries - 1, needRange, headers: extraHeaders })
    }
    throw new Error(`HTTP ${code}`)
  }

  // 服务器无视 Range 回了 200 全量：只有单段（要的是整个文件）才安全接受。
  // 多段时宁可报错重试，也不能把全量写进一个分片。
  if (code === 200 && needRange) {
    res.destroy()
    if (retries > 0 && !signal?.aborted) {
      await sleep(backoffMs(retries))
      return fetchSegment({ url, start, end, file, timeoutMs, signal, retries: retries - 1, needRange, headers: extraHeaders })
    }
    throw new Error('服务器忽略了 Range 请求')
  }

  const ws = createWriteStream(file, { flags: 'a', highWaterMark: 1024 * 1024 })

  try {
    await new Promise((resolve, reject) => {
      const stallMs = Math.max(timeoutMs, 45000)
      let settled = false
      let stallTimer = setTimeout(() => res.destroy(new Error(`分段停滞（${from}-${end}）`)), stallMs)
      const arm = () => {
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => res.destroy(new Error(`分段停滞（${from}-${end}）`)), stallMs)
      }
      const settle = (fn, v) => {
        if (settled) return
        settled = true
        clearTimeout(stallTimer)
        fn(v)
      }
      res.on('data', arm)
      res.on('error', (e) => settle(reject, e))
      res.pipe(ws)
      ws.on('error', (e) => settle(reject, e))
      // 只认 ws 的 close：res 'end' 子早一步触发，那时数据可能还在缓冲区，
      // 踩着这步去 merge 会读到写了一半的分片。
      ws.on('close', () => settle(resolve))
    })
  } catch (e) {
    try {
      ws.destroy()
    } catch {}
    // res 也要销毁：否则底层 socket 会一直挂着流动，重试开新连接时旧连接占着不放
    try {
      res.destroy()
    } catch {}
    if (retries > 0 && !signal?.aborted) {
      await sleep(backoffMs(retries))
      // ⚠️ needRange 必须原样带下去：漏了它，第 0 段（existing=0）重试时会不带 Range，
      // 服务器回 200 全量，整个文件灌进 part0，合并出来正好两倍大小。
      return fetchSegment({ url, start, end, file, timeoutMs, signal, retries: retries - 1, needRange, headers: extraHeaders })
    }
    throw e
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 合并分片
// ─────────────────────────────────────────────────────────────────────────────

async function mergeParts(parts, target, signal) {
  // 大缓冲：默认 16KB 在 GB 级文件上就是几万次 write 系统调用
  const ws = createWriteStream(target, { flags: 'w', highWaterMark: 1024 * 1024 })
  let paused = false
  let resume = null
  let wsErr = null
  const onDrain = () => {
    if (paused) {
      paused = false
      resume?.()
    }
  }
  // ws 的 error 必须从头挂着：循环里磁盘满/写失败时没人接 'error' 会直接崩进程
  const onWsError = (e) => {
    wsErr = wsErr || e
  }
  ws.on('drain', onDrain)
  ws.on('error', onWsError)

  try {
    for (const p of parts) {
      if (signal?.aborted) throw new Error('已取消')
      await new Promise((resolve, reject) => {
        const rs = createReadStream(p, { highWaterMark: 1024 * 1024 })
        rs.on('data', (c) => {
          if (wsErr) {
            rs.destroy()
            reject(wsErr)
            return
          }
          if (!ws.write(c)) {
            rs.pause()
            paused = true
            resume = () => rs.resume()
          }
        })
        rs.on('end', resolve)
        rs.on('error', reject)
        // 没读到 end 就 close（被销毁/读失败）不能当成功
        rs.on('close', () => {
          if (!rs.readableEnded) reject(new Error(`读取分片中断：${p}`))
        })
      })
      if (wsErr) throw wsErr
    }
    await new Promise((resolve, reject) => {
      if (wsErr) return reject(wsErr)
      ws.once('error', reject)
      ws.end(() => resolve())
    })
  } finally {
    ws.off('drain', onDrain)
    if (!ws.writableEnded) ws.destroy()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 任务表（内存）
// ─────────────────────────────────────────────────────────────────────────────

const tasks = new Map()
const MAX_RETAINED_TASKS = 100
const MAX_TASKS_PER_STATUS = 20
const MAX_QUEUE_SIZE = 20
const MAX_THREADS = 16

function publicTask(t) {
  const pct = t.size ? Math.min(100, Math.floor((t.got / t.size) * 100)) : null
  const elapsedSec = Math.round(((t.endedAt || Date.now()) - t.startedAt) / 100) / 10
  return {
    id: t.id,
    url: t.url,
    status: t.status,
    filename: t.filename,
    target: t.target,
    size: t.size,
    got: t.got,
    percent: pct,
    threads: t.threads,
    elapsedSec,
    error: t.error || '',
  }
}

export function taskList() {
  return [...tasks.values()].map(publicTask).sort((a, b) => (a.id < b.id ? 1 : -1))
}

export function getTask(id) {
  const t = tasks.get(id)
  return t ? publicTask(t) : null
}

export function cancelTask(id) {
  const t = tasks.get(id)
  if (!t || t.status === 'complete' || t.status === 'cancelled' || t.status === 'error') return false
  if (t.abort.signal.aborted) return false
  t.abort.abort()
  t.status = 'cancelled'
  t.endedAt = Date.now()
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// 镜像回退：直连不通时试 github 加速前缀
// ─────────────────────────────────────────────────────────────────────────────

const MIRRORS = (process.env.DL_MIRRORS || 'https://gh-proxy.com/,https://ghproxy.net/')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

function mirrorCandidates(url) {
  if (MIRRORS.some((m) => url.startsWith(m))) return []
  if (!/github\.com|githubusercontent\.com|codeload\.github\.com/i.test(url)) return []
  return MIRRORS.map((m) => m + url)
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────

/** 同步探测 + 注册任务，立刻返回 taskId（后台开跑）。 */
export function startDownload(url, opts = {}) {
  const active = [...tasks.values()].filter((t) => t.status === 'probing' || t.status === 'running').length
  if (active >= MAX_RETAINED_TASKS) throw new Error(`下载任务已达上限（${MAX_RETAINED_TASKS}），请稍后再试`)
  if (tasks.size >= MAX_RETAINED_TASKS) {
    const finished = [...tasks.values()]
      .filter((t) => t.status === 'complete' || t.status === 'cancelled' || t.status === 'error')
      .sort((a, b) => a.endedAt - b.endedAt)
    while (tasks.size >= MAX_RETAINED_TASKS && finished.length) tasks.delete(finished.shift().id)
  }

  const ac = new AbortController()
  const task = {
    id: randomUUID().slice(0, 8),
    url,
    filename: '',
    target: '',
    size: 0,
    got: 0,
    threads: 1,
    status: 'probing',
    startedAt: Date.now(),
    endedAt: null,
    abort: ac,
    error: '',
  }
  tasks.set(task.id, task)
  task.promise = runTask(task, opts, ac).catch((e) => {
    // 取消和真失败要分开：取消是用户主动的，不该在状态表里报错。
    if (ac.signal.aborted) {
      task.status = 'cancelled'
      task.error = ''
      task.endedAt = Date.now()
      return { ok: false, id: task.id, error: '已取消' }
    }
    task.status = 'error'
    task.error = e?.message ?? String(e)
    task.endedAt = Date.now()
    return { ok: false, id: task.id, error: task.error }
  })
  return task
}

async function runTask(t, opts, ac) {
  const signal = ac.signal
  const {
    outDir = DEFAULT_DIR,
    filename,
    threads = 8,
    overwrite = false,
    timeoutSec = 1800,
    extraHeaders = {},
  } = opts
  const startedAt = t.startedAt
  mkdirSync(outDir, { recursive: true })

  let finalUrl = t.url
  let info = null
  let lastErr = null
  for (const cand of [t.url, ...mirrorCandidates(t.url)]) {
    try {
      info = await probe(cand, { signal, headers: extraHeaders })
      if (info.ok) {
        finalUrl = cand
        break
      }
      lastErr = new Error(`HTTP ${info.status}`)
    } catch (e) {
      if (signal.aborted) break
      lastErr = e
    }
  }
  if (!info?.ok) throw lastErr || new Error('探测失败')

  const name = filename || info.filename
  const target = overwrite ? path.join(outDir, name) : uniquePath(outDir, name)
  const size = info.size

  let n = 1
  if (info.acceptRanges && size > 2 * 1024 * 1024) {
    const requestedThreads = Number.isFinite(Number(threads)) ? Math.trunc(Number(threads)) : 8
    n = Math.max(1, Math.min(MAX_THREADS, requestedThreads, Math.ceil(size / (1024 * 1024))))
  }

  // overwrite=true：上次残留的 .part 必须清掉。否则 fetchSegment 会把旧分片
  // 当成「已下载部分」接着续，拼出一个内容错位的坏文件。
  if (overwrite) {
    for (let i = 0; i < 128; i++) {
      const p = `${target}.part${i}`
      if (!existsSync(p)) break
      try {
        rmSync(p)
      } catch {}
    }
    try {
      if (existsSync(target)) rmSync(target)
    } catch {}
  }

  t.url = finalUrl
  t.filename = path.basename(target)
  t.target = target
  t.size = size
  t.threads = n
  t.status = 'running'

  const parts = []
  const segSize = Math.ceil(size / n)
  const segs = []
  for (let i = 0; i < n; i++) {
    const start = i * segSize
    const end = Math.min(size - 1, start + segSize - 1)
    if (start > end) break
    const file = n === 1 ? target : `${target}.part${i}`
    if (n > 1) parts.push(file)
    segs.push({ start, end, file })
  }
  // 进度靠 stat 分片文件累加，不靠计数器：重试、续传、断了重连都不会算错。
  const measure = () => {
    let sum = 0
    for (const s of segs) {
      try {
        sum += statSync(s.file).size
      } catch {}
    }
    t.got = Math.min(sum, size || sum)
  }
  measure()
  const progressTimer = setInterval(measure, 500)
  progressTimer.unref?.()

  const deadline = startedAt + timeoutSec * 1000
  let timedOut = false
  const timer = setInterval(() => {
    if (!timedOut && Date.now() > deadline && t.status === 'running') {
      timedOut = true
      ac.abort()
    }
  }, 1000)
  timer.unref?.()

  try {
    if (n === 1) {
      await fetchSegment({
        url: finalUrl,
        start: 0,
        end: size ? size - 1 : Number.MAX_SAFE_INTEGER,
        file: target,
        signal,
        headers: extraHeaders,
      })
    } else {
      await Promise.all(
        segs.map((s) =>
          fetchSegment({
            url: finalUrl,
            start: s.start,
            end: s.end,
            file: s.file,
            signal,
            needRange: true,
            headers: extraHeaders,
          })
        )
      )
      await mergeParts(parts, target, signal)
      for (const p of parts) {
        try {
          rmSync(p)
        } catch {}
      }
    }
    if (timedOut) throw new Error(`超时 ${timeoutSec}s`)
    const st = statSync(target)
    // 必须严格等于：只查 < 会放过「分片拼多了」的坏文件（比如第 0 段被 200 全量灌满）
    if (size && st.size !== size) {
      throw new Error(`大小不符：落盘 ${st.size} 字节，应为 ${size} 字节（可能分片错位或文件已变更）`)
    }
    t.got = st.size
    t.status = 'complete'
    t.endedAt = Date.now()
    return {
      ok: true,
      id: t.id,
      path: target,
      size: st.size,
      elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
    }
  } finally {
    clearInterval(timer)
    clearInterval(progressTimer)
  }
}

export function human(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let i = -1
  let x = v
  do {
    x /= 1024
    i++
  } while (x >= 1024 && i < u.length - 1)
  return `${x.toFixed(x < 10 ? 2 : 1)} ${u[i]}`
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP 工具
// ─────────────────────────────────────────────────────────────────────────────

const s = (description) => ({ type: 'string', description })
const n = (description) => ({ type: 'number', description })

function fmtProgress(t) {
  const icon = { complete: '✅', running: '⬇️', probing: '🔎', error: '❌', cancelled: '⛔' }[t.status] || '·'
  const pct = t.percent !== null && t.percent !== undefined ? `${t.percent}%` : ''
  const size = t.size ? `${human(t.got)}/${human(t.size)}` : t.got ? human(t.got) : ''
  return `${icon} ${t.id}  ${t.status.padEnd(9)} ${(pct + ' ' + size).trim().padEnd(22)} ${t.filename || t.url}${t.error ? `  ← ${t.error}` : ''}`
}

export function createDownloadTools() {
  return [
    {
      name: 'download_file',
      description:
        '【下载首选】用内置引擎下载一个文件并落盘（Range 多段并发 + 断点续传 + 失败重试 + github 镜像回退）。' +
        '任何需要把远程文件存到本地的时候都先用它 —— 比 bash 里跑 curl / wget / Invoke-WebRequest 更好：' +
        '多段并发更快、断了能续、进度能查、被墙能回退镜像、有超时不会挂死。' +
        '默认等下载完返回本地路径和大小；async=true 则立刻返回任务 id，配合 download_status 追进度。' +
        '不依赖任何外部下载器。',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url: s('http/https 下载链接'),
          outDir: s('保存目录，默认 %USERPROFILE%\\Downloads（或环境变量 DL_DIR）'),
          filename: s('指定文件名；不给就从 content-disposition / URL 推'),
          threads: n(`并发段数，默认 8，最多 16（仅 >2MB 且服务器支持 Range 时生效）`),
          overwrite: { type: 'boolean', description: '重名时覆盖，默认 false（自动补 (2)）' },
          timeoutSec: n('总超时秒数，默认 1800'),
          headers: {
            type: 'object',
            description: '额外请求头（如网盘直链要的 cookie / referer），对象形式：{"cookie":"...","referer":"..."}',
            additionalProperties: { type: 'string' },
          },
          async: { type: 'boolean', description: 'true = 后台下载，立刻返回 task id' },
          waitSec: n('async 模式下先盯多少秒确认探测成功，默认 0'),
        },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (a) => {
        const url = String(a.url || '').trim()
        if (!/^https?:\/\//i.test(url)) return { ok: false, text: `只支持 http/https 链接：${url}` }
        const t = startDownload(url, {
          outDir: a.outDir || DEFAULT_DIR,
          filename: a.filename,
          threads: a.threads ?? 8,
          overwrite: Boolean(a.overwrite),
          timeoutSec: a.timeoutSec ?? 1800,
          extraHeaders: a.headers && typeof a.headers === 'object' ? a.headers : {},
        })
        if (a.async) {
          const wait = a.waitSec ?? 0
          if (wait > 0) {
            await Promise.race([t.promise, new Promise((r) => setTimeout(r, wait * 1000))])
          }
          const cur = getTask(t.id)
          return {
            ok: true,
            id: t.id,
            task: cur,
            text: `已在后台开始：${t.id}\n${fmtProgress(cur)}\n用 download_status(id="${t.id}") 追进度。`,
          }
        }
        const r = await t.promise
        if (r.ok) {
          return {
            ok: true,
            id: r.id,
            path: r.path,
            size: r.size,
            elapsedSec: r.elapsedSec,
            text: `✅ 下载完成\n路径：${r.path}\n大小：${human(r.size)}\n耗时：${r.elapsedSec}s\n连接：${getTask(r.id)?.threads ?? 1} 段`,
          }
        }
        const cur = getTask(t.id)
        return {
          ok: false,
          id: t.id,
          ...r,
          text: `❌ 下载失败：${cur?.error || r.error || '未知错误'}\n${cur ? fmtProgress(cur) : ''}`,
        }
      },
    },

    {
      name: 'download_queue',
      description: `一次提交多个链接，最多 ${MAX_QUEUE_SIZE} 个，全部后台下载并返回 task id。之后用 download_status 看进度。`,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          urls: { type: 'array', items: { type: 'string' }, description: `链接列表，最多 ${MAX_QUEUE_SIZE} 个` },
          outDir: s('保存目录（对这批统一生效）'),
          threads: n('每个任务的并发段数，默认 8，最多 16'),
          timeoutSec: n('每个任务的总超时秒数，默认 1800'),
          headers: {
            type: 'object',
            description: '额外请求头（对这批统一生效），如 {"cookie":"...","referer":"..."}',
            additionalProperties: { type: 'string' },
          },
        },
        required: ['urls'],
        additionalProperties: false,
      },
      run: async (a) => {
        const requested = Array.isArray(a.urls) ? a.urls.length : 0
        const urls = (Array.isArray(a.urls) ? a.urls.slice(0, MAX_QUEUE_SIZE) : [])
          .map((u) => String(u).trim())
          .filter(Boolean)
        if (!urls.length) return { ok: false, text: 'urls 是空的。' }
        const extraHeaders = a.headers && typeof a.headers === 'object' ? a.headers : {}
        const ids = []
        const lines = []
        for (const u of urls) {
          if (!/^https?:\/\//i.test(u)) {
            lines.push(`⛔ ${u}  (不是 http/https)`)
            continue
          }
          const t = startDownload(u, {
            outDir: a.outDir || DEFAULT_DIR,
            threads: a.threads ?? 8,
            timeoutSec: a.timeoutSec ?? 1800,
            extraHeaders,
          })
          ids.push(t.id)
          lines.push(`⬇️ ${t.id}  ${u}`)
        }
        return {
          ok: ids.length > 0,
          ids,
          count: ids.length,
          text: `已提交 ${ids.length}/${urls.length} 个任务${requested > MAX_QUEUE_SIZE ? `（每批最多 ${MAX_QUEUE_SIZE} 个，忽略其余 ${requested - MAX_QUEUE_SIZE} 个）` : ''}：\n${lines.join('\n')}\n用 download_status 看进度。`,
        }
      },
    },

    {
      name: 'download_status',
      description: '看下载任务的进度（内存里所有任务 / 指定 id）。已落地的文件会计真实磁盘大小。',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: s('任务 id；不给就列全部'),
          limit: n(`最多列出多少个最近任务，默认 ${MAX_TASKS_PER_STATUS}，最大 ${MAX_RETAINED_TASKS}`),
        },
        additionalProperties: false,
      },
      run: async (a) => {
        if (a.id) {
          const t = getTask(a.id)
          if (!t) return { ok: false, text: `没有这个任务：${a.id}（服务重启过的话任务表已清空）` }
          return { ok: true, task: t, text: fmtProgress(t) }
        }
        const all = taskList()
        const limit = Math.max(1, Math.min(MAX_RETAINED_TASKS, Math.trunc(Number(a.limit) || MAX_TASKS_PER_STATUS)))
        const list = all.slice(0, limit)
        if (!list.length) return { ok: true, tasks: [], text: '当前没有下载任务。' }
        return {
          ok: true,
          tasks: list,
          text: `显示最近 ${list.length}/${all.length} 个任务：\n` + list.map(fmtProgress).join('\n'),
        }
      },
    },

    {
      name: 'download_cancel',
      description: '取消一个正在下载的任务（已下好的 .part 分片会留在磁盘上）。',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { id: s('任务 id') },
        required: ['id'],
        additionalProperties: false,
      },
      run: async (a) => {
        const ok = cancelTask(a.id)
        return { ok, text: ok ? `已取消 ${a.id}` : `${a.id} 不存在或不在下载中` }
      },
    },

    {
      name: 'download_probe',
      description: '只探测一个链接：文件大小、文件名、是否支持 Range 断点、内容类型、最终跳转地址。不下载。',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url: s('http/https 链接'),
          headers: {
            type: 'object',
            description: '额外请求头（如网盘直链要的 cookie / referer）',
            additionalProperties: { type: 'string' },
          },
        },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (a) => {
        try {
          const r = await probe(a.url, { headers: a.headers && typeof a.headers === 'object' ? a.headers : undefined })
          const lines = [
            `状态     : ${r.status}${r.ok ? ' ✅' : ' ❌'}`,
            `文件名   : ${r.filename}`,
            `大小     : ${r.size ? `${human(r.size)} (${r.size} B)` : '(未知)'}`,
            `断点续传 : ${r.acceptRanges ? '支持 ✅' : '不支持'}`,
            `类型     : ${r.mime || '-'}`,
            r.url !== a.url ? `最终地址 : ${r.url}` : null,
          ].filter(Boolean)
          return { ok: r.ok, ...r, text: lines.join('\n') }
        } catch (e) {
          return { ok: false, text: `探测失败：${e?.message ?? e}` }
        }
      },
    },
  ]
}

export function describeDownload() {
  return { available: true, tools: 5, text: `download 内置引擎可用（5 个工具，默认存 ${DEFAULT_DIR}）` }
}
