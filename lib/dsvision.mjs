#!/usr/bin/env node
/**
 * ds-web-vision —— 借 DeepSeek 免费网页版（chat.deepseek.com）的视觉模型给不会看图的 agent 识图。
 *
 * 流程：新建一个网页会话 → 上传图片 → fork 成 vision 文件 → 走 SSE 问一句 → 拿到回答 →
 *       **无论成功失败，都立刻把那个会话删掉**。
 *
 * 零第三方依赖（Node ≥ 18 的内置 fetch / FormData / WebAssembly），所以不需要 npm install。
 * 登录令牌来自 ~/.ds_web_token.json（或环境变量 DS_WEB_TOKEN），与 deepseek-vision-mcp 的格式兼容：
 *     {"token": "<chat.deepseek.com 的 userToken>"}
 */
import { readFile, writeFile, chmod, stat } from 'node:fs/promises'
import { readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const VERSION = '1.0.0'
export const HOST = 'https://chat.deepseek.com'
export const TOKEN_FILE =
  process.env.DS_WEB_TOKEN_FILE_CHAT ||
  path.join(os.homedir(), '.ds_web_token.json')
export const WASM_PATH = path.join(__dirname, 'sha3_wasm_bg.wasm')
export const SCRIPT_PATH = path.join(__dirname, 'dsvision.mjs')

export const DEFAULT_QUESTION =
  '请描述这张图片里有什么：画面内容、场景、人物或物体，以及图上能看清的文字。用中文回答，尽量具体。'

export function clipAnswer(text, requestedMax = 12000) {
  const maxChars = Number.isFinite(Number(requestedMax)) && Number(requestedMax) > 0
    ? Math.min(Math.trunc(Number(requestedMax)), 24000)
    : 12000
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n\n…（已截断，原文 ${text.length} 字符）`
    : text
}

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export class DsvError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DsvError'
  }
}
export class NotLoggedInError extends DsvError {
  constructor(message) {
    super(message)
    this.name = 'NotLoggedInError'
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 令牌
// ─────────────────────────────────────────────────────────────────────────────

export function maskToken(t) {
  if (!t || t.length < 12) return '***'
  return `${t.slice(0, 6)}…${t.slice(-4)}`
}

/** 读本地登录令牌；没有就返回 null。优先级：DS_WEB_TOKEN 环境变量 → ~/.ds_web_token.json */
export function readToken() {
  const env = (process.env.DS_WEB_TOKEN || '').trim()
  if (env) return env
  try {
    if (!existsSync(TOKEN_FILE)) return null
    const j = JSON.parse(readFileSync(TOKEN_FILE, 'utf8'))
    const t = j.token ?? j.userToken ?? j.value
    if (typeof t === 'string' && t.trim()) return t.trim()
  } catch {
    /* 文件损坏就当没登录 */
  }
  return null
}

export async function saveToken(token, meta = {}) {
  const body = { token: token.trim(), ts: Date.now(), from: meta.from || 'manual' }
  if (meta.label) body.label = meta.label
  await writeFile(TOKEN_FILE, JSON.stringify(body, null, 2), { mode: 0o600 })
  await chmod(TOKEN_FILE, 0o600).catch(() => {})
  return TOKEN_FILE
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP 基础
// ─────────────────────────────────────────────────────────────────────────────

function baseHeaders() {
  return {
    'user-agent': UA,
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-version': '2.3.0',
    'x-client-platform': 'web',
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': '28800',
    origin: 'https://chat.deepseek.com',
    referer: 'https://chat.deepseek.com/',
  }
}

function authHeaders(token, powResponse) {
  const h = baseHeaders()
  h.authorization = `Bearer ${token}`
  if (powResponse) h['x-ds-pow-response'] = powResponse
  return h
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 调 chat.deepseek.com 的 JSON 接口。
 * 统一检查外层 code 与 data.biz_code，任何非 0 都抛 DsvError（登录失效抛 NotLoggedInError）。
 */
async function apiJson(token, method, apiPath, { body, query, timeoutMs = 60000, skipAuthThrow = false } = {}) {
  const url = new URL(apiPath, HOST)
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v))
  const headers = authHeaders(token)
  let payload
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let res
  try {
    res = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new DsvError(`请求 chat.deepseek.com 失败: ${e?.message || e}`)
  }
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch {
    throw new DsvError(`DeepSeek 返回了非 JSON（HTTP ${res.status}）: ${text.slice(0, 200)}`)
  }
  if (!res.ok) throw new DsvError(`DeepSeek HTTP ${res.status}: ${text.slice(0, 200)}`)
  if (j.code !== 0) {
    const msg = j.msg || `code=${j.code}`
    if (!skipAuthThrow && (j.code === 40003 || /Authorization|signed out|Missing Token/i.test(msg))) {
      throw new NotLoggedInError(`DeepSeek 网页版登录已失效（${msg}）`)
    }
    throw new DsvError(`DeepSeek 接口错误：${msg}`)
  }
  const bizCode = j.data?.biz_code
  if (bizCode !== undefined && bizCode !== 0) {
    throw new DsvError(`DeepSeek 业务错误：${j.data?.biz_msg || `biz_code=${bizCode}`}`)
  }
  return j
}

// ─────────────────────────────────────────────────────────────────────────────
// PoW（DeepSeekHashV1，官方 wasm）
// ─────────────────────────────────────────────────────────────────────────────

let wasmModulePromise = null
function loadWasmModule() {
  if (!wasmModulePromise) {
    wasmModulePromise = readFile(WASM_PATH).then((buf) => WebAssembly.compile(buf))
  }
  return wasmModulePromise
}

/** 解一个 PoW challenge，返回 answer（整数）。 */
export async function solvePow(challenge) {
  const module = await loadWasmModule()
  const instance = await WebAssembly.instantiate(module, {})
  const ex = instance.exports
  const mem = ex.memory
  const wasmSolve = ex.wasm_solve
  const alloc = ex.__wbindgen_export_0
  const addStack = ex.__wbindgen_add_to_stack_pointer
  if (!wasmSolve || !alloc || !addStack || !mem) {
    throw new DsvError('PoW wasm 导出函数不完整，无法求解')
  }
  const writeString = (s) => {
    const bytes = Buffer.from(s, 'utf8')
    const ptr = alloc(bytes.length, 1)
    new Uint8Array(mem.buffer).set(bytes, ptr)
    return [ptr, bytes.length]
  }
  const prefix = `${challenge.salt}_${challenge.expire_at}_`
  const retptr = addStack(-16)
  try {
    const [chPtr, chLen] = writeString(challenge.challenge)
    const [pfxPtr, pfxLen] = writeString(prefix)
    wasmSolve(retptr, chPtr, chLen, pfxPtr, pfxLen, Number(challenge.difficulty))
    const status = new Int32Array(mem.buffer)[retptr / 4]
    const value = new Float64Array(mem.buffer)[(retptr + 8) / 8]
    if (status === 0) throw new DsvError('PoW 求解失败（wasm 返回 0）')
    const answer = Math.floor(value)
    if (!Number.isFinite(answer)) throw new DsvError('PoW 求解返回了无效答案')
    return answer
  } finally {
    addStack(16)
  }
}

async function powHeader(token, targetPath) {
  const j = await apiJson(token, 'POST', '/api/v0/chat/create_pow_challenge', {
    body: { target_path: targetPath },
  })
  const ch = j.data?.biz_data?.challenge
  if (!ch) throw new DsvError('create_pow_challenge 没有返回 challenge')
  const answer = await solvePow(ch)
  const payload = {
    algorithm: ch.algorithm,
    challenge: ch.challenge,
    salt: ch.salt,
    answer,
    signature: ch.signature,
    target_path: targetPath,
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

// ─────────────────────────────────────────────────────────────────────────────
// 登录状态
// ─────────────────────────────────────────────────────────────────────────────

export function loginHint() {
  return (
    `先在终端运行一次：\n` +
    `  node ${SCRIPT_PATH} login\n` +
    `（或在 Pi 里用 /dslogin <手机号> <密码> [agent]；` +
    `也可以用 node ${SCRIPT_PATH} login --token <userToken> 粘贴令牌；` +
    `登录后令牌保存在 ${TOKEN_FILE}）`
  )
}

/** 检查令牌是否有效。不抛异常，返回结构化结果。 */
export async function checkLogin(token = readToken()) {
  if (!token) {
    return { ok: false, loggedIn: false, reason: 'not_logged_in', tokenFile: TOKEN_FILE, hint: loginHint() }
  }
  try {
    const j = await apiJson(token, 'GET', '/api/v0/users/current', { skipAuthThrow: true })
    if (j.code !== 0) {
      return {
        ok: false,
        loggedIn: false,
        reason: 'token_invalid',
        message: j.msg || `code=${j.code}`,
        tokenMasked: maskToken(token),
        tokenFile: TOKEN_FILE,
        hint: loginHint(),
      }
    }
    const biz = j.data?.biz_data || {}
    const user = biz.user || biz
    const label = user.email || user.mobile_number || user.mobile || biz.email || ''
    return {
      ok: true,
      loggedIn: true,
      tokenMasked: maskToken(token),
      label: label ? String(label) : '',
      tokenFile: TOKEN_FILE,
    }
  } catch (e) {
    return {
      ok: false,
      loggedIn: false,
      reason: 'error',
      message: e?.message || String(e),
      tokenMasked: maskToken(token),
      tokenFile: TOKEN_FILE,
      hint: loginHint(),
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 登录（账号密码 / 粘贴 userToken）
// ─────────────────────────────────────────────────────────────────────────────

const DEVICE_IDS_FILE = path.join(__dirname, 'device-ids.json')
let _deviceIds = null
function pickDeviceId() {
  if (!_deviceIds) {
    try {
      const arr = JSON.parse(readFileSync(DEVICE_IDS_FILE, 'utf8'))
      _deviceIds = Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.length > 20) : []
    } catch {
      _deviceIds = []
    }
  }
  if (_deviceIds.length) return _deviceIds[Math.floor(Math.random() * _deviceIds.length)]
  return randomUUID()
}

function iosHeaders() {
  const uas = [
    'DeepSeek/2 CFNetwork/1568.100.1 Darwin/24.0.0',
    'DeepSeek/2.1 CFNetwork/1568.100.1 Darwin/24.0.0',
    'DeepSeek/2 CFNetwork/1490.0.4 Darwin/23.4.0',
    'DeepSeek/2 CFNetwork/1410.0.3 Darwin/22.4.0',
    'DeepSeek/2.0 CFNetwork/1568.100.1 Darwin/24.1.0',
    'DeepSeek/2 CFNetwork/1474.4 Darwin/23.2.0',
  ]
  const vers = ['2.0.4', '2.0.2', '2.1.0', '2.0.1', '1.10.1', '2.0.0']
  const tz = ['28800', '3600', '0', '7200', '32400', '10800', '-14400', '25200']
  const pick = (a) => a[Math.floor(Math.random() * a.length)]
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': pick(uas),
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-locale': 'zh_CN',
    'x-client-platform': 'ios',
    'x-client-timezone-offset': pick(tz),
    'x-client-version': pick(vers),
    'x-rangers-id': String(Math.floor(1e18 + Math.random() * 9e18)),
  }
}

/** 用 chat.deepseek.com 的账号密码登录取 userToken（token 只存本地）。 */
export async function loginWithPassword({ email, mobile, areaCode = '+86', password }) {
  const mail = (email || '').trim()
  const tel = (mobile || '').trim()
  if (!password) throw new DsvError('缺少密码')
  if (!mail && !tel) throw new DsvError('需要邮箱或手机号')
  const deviceId = pickDeviceId()
  const payload = {
    password,
    os: 'ios',
    device_id: deviceId,
    email: mail,
    mobile: mail ? '' : tel,
    area_code: mail ? '' : areaCode || '+86',
  }
  const res = await fetch(`${HOST}/api/v0/users/login`, {
    method: 'POST',
    headers: iosHeaders(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  })
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch {
    throw new DsvError(`登录接口返回了非 JSON（HTTP ${res.status}）: ${text.slice(0, 200)}`)
  }
  if (j?.code === 202 || j?.detail) {
    throw new DsvError(`登录被风控拦截，请稍后重试：${text.slice(0, 160)}`)
  }
  if (j.code !== 0 || (j.data?.biz_code ?? 0) !== 0) {
    const msg = j.data?.biz_msg || j.msg || `code=${j.code} biz_code=${j.data?.biz_code}`
    throw new DsvError(`登录失败：${msg}`)
  }
  const token = j.data?.biz_data?.user?.token || j.data?.biz_data?.token
  if (!token) throw new DsvError('登录成功但响应里没有 token')
  const label = mail || tel
  await saveToken(token, { from: 'login-api', label })
  return { ok: true, tokenMasked: maskToken(token), label, tokenFile: TOKEN_FILE }
}

// ─────────────────────────────────────────────────────────────────────────────
// 会话 / 上传 / 问答
// ─────────────────────────────────────────────────────────────────────────────

export async function createSession(token) {
  const j = await apiJson(token, 'POST', '/api/v0/chat_session/create', { body: {} })
  const id = j.data?.biz_data?.chat_session?.id ?? j.data?.biz_data?.id
  if (!id) throw new DsvError('创建 DeepSeek 会话失败：响应里没有 chat_session.id')
  return String(id)
}

export async function deleteSession(token, sessionId) {
  try {
    const j = await apiJson(token, 'POST', '/api/v0/chat_session/delete', {
      body: { chat_session_id: sessionId },
    })
    const biz = j.data?.biz_code
    return biz === 0 || biz === undefined
  } catch {
    return false
  }
}

export async function loadImage(p) {
  const abs = path.resolve(String(p).replace(/^~(?=$|\/)/, os.homedir()))
  let st
  try {
    st = await stat(abs)
  } catch {
    throw new DsvError(`图片不存在: ${p}`)
  }
  if (!st.isFile()) throw new DsvError(`不是文件: ${abs}`)
  const ext = path.extname(abs).toLowerCase()
  if (!IMAGE_EXTS.has(ext)) {
    throw new DsvError(`不支持的图片格式 ${ext || '(无后缀)'}，支持: ${[...IMAGE_EXTS].join(' ')}`)
  }
  if (st.size === 0) throw new DsvError(`图片是空文件: ${abs}`)
  const buf = await readFile(abs)
  return { abs, buf, name: path.basename(abs), mime: MIME[ext], size: st.size }
}

async function uploadFile(token, img) {
  const pow = await powHeader(token, '/api/v0/file/upload_file')
  const fd = new FormData()
  fd.append('file', new Blob([img.buf], { type: img.mime }), img.name)
  let res
  try {
    res = await fetch(`${HOST}/api/v0/file/upload_file`, {
      method: 'POST',
      headers: authHeaders(token, pow),
      body: fd,
      signal: AbortSignal.timeout(120000),
    })
  } catch (e) {
    throw new DsvError(`上传图片失败: ${e?.message || e}`)
  }
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch {
    throw new DsvError(`上传图片返回了非 JSON（HTTP ${res.status}）: ${text.slice(0, 200)}`)
  }
  if (j.code !== 0) throw new DsvError(`上传图片失败：${j.msg || j.code}`)
  const bizCode = j.data?.biz_code
  if (bizCode !== undefined && bizCode !== 0) {
    throw new DsvError(`上传图片失败：${j.data?.biz_msg || `biz_code=${bizCode}`}`)
  }
  const id = j.data?.biz_data?.id
  if (!id) throw new DsvError('上传图片成功但响应里没有 file id')
  return String(id)
}

async function waitForFilesReady(token, fileIds, timeoutMs = 60000, pollMs = 500) {
  const pending = new Set(fileIds.map(String).filter(Boolean))
  const deadline = Date.now() + timeoutMs
  const lastStatus = {}
  while (pending.size) {
    for (const id of [...pending]) {
      const j = await apiJson(token, 'GET', '/api/v0/file/fetch_files', { query: { file_ids: id } })
      const files = j.data?.biz_data?.files || []
      const info = files.find((f) => String(f.id) === id)
      if (!info) {
        lastStatus[id] = 'MISSING'
        continue
      }
      const status = String(info.status || '').toUpperCase()
      lastStatus[id] = status || 'UNKNOWN'
      // 图片没有可 OCR 文字时会报 CONTENT_EMPTY，但像素已经可用了
      if (status === 'SUCCESS' || status === 'CONTENT_EMPTY') {
        pending.delete(id)
      } else if (status.includes('FAIL') || info.error_code) {
        throw new DsvError(
          `DeepSeek 图片解析失败: file_id=${id}, reason=${info.error_code || status}`
        )
      }
    }
    if (!pending.size) return
    if (Date.now() >= deadline) {
      throw new DsvError(`等待 DeepSeek 图片解析超时: ${JSON.stringify(lastStatus)}`)
    }
    await sleep(pollMs)
  }
}

async function forkFilesForModel(token, fileIds, modelType = 'default') {
  const out = []
  for (const id of fileIds) {
    try {
      const j = await apiJson(token, 'POST', '/api/v0/file/fork_file_task', {
        body: { file_id: id, to_model_type: modelType },
      })
      const fid = j.data?.biz_data?.id
      if (!fid) throw new DsvError('fork_file_task 未返回视觉文件 ID')
      out.push(String(fid))
    } catch (e) {
      // 新版接口：图片上传后本来就能直接给模型看，fork 会回 "model kind satisfied"
      if (/model kind satisfied/i.test(String(e?.message || ''))) {
        out.push(String(id))
      } else {
        throw e
      }
    }
  }
  return out
}

/**
 * 解析 DeepSeek 的 SSE 补全流。
 * 格式：首块快照（response.fragments[]，type 含 THINK 是思考、否则正文）+ 后续 JSON Patch 增量。
 */
export async function readCompletionStream(res, onDelta) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let text = ''
  let thinking = ''
  let messageId = null
  let activeChannel = 'text'
  let finished = false

  const appendContent = (content, channel) => {
    if (typeof content !== 'string' || !content) return
    if (channel === 'thinking') thinking += content
    else text += content
    if (onDelta) onDelta({ channel, content })
  }
  const appendFragment = (fr) => {
    if (!fr || typeof fr !== 'object') return
    const type = String(fr.type || 'RESPONSE').toUpperCase()
    activeChannel = type.includes('THINK') ? 'thinking' : 'text'
    appendContent(fr.content, activeChannel)
  }
  const handleLine = (line) => {
    if (!line.startsWith('data:')) return
    const raw = line.slice(5).trim()
    if (!raw) return
    if (raw === '[DONE]') {
      finished = true
      return
    }
    let chunk
    try {
      chunk = JSON.parse(raw)
    } catch {
      return
    }
    if (!chunk || typeof chunk !== 'object' || !('v' in chunk)) return
    const v = chunk.v
    const p = typeof chunk.p === 'string' ? chunk.p : ''
    if (p === 'response/status' && v === 'FINISHED') {
      finished = true
      return
    }
    if (p === 'response/message_id') {
      messageId = v
      return
    }
    if (v && typeof v === 'object') {
      const response = v.response
      if (response && typeof response === 'object') {
        if (response.message_id != null) messageId = response.message_id
        for (const frag of response.fragments || []) appendFragment(frag)
      } else {
        appendFragment(v)
      }
      return
    }
    if (typeof v !== 'string') return
    if (p === 'response/thinking_content') {
      activeChannel = 'thinking'
      appendContent(v, 'thinking')
    } else if (p === 'response/content') {
      activeChannel = 'text'
      appendContent(v, 'text')
    } else if (p.startsWith('response/fragments/') && p.endsWith('/content')) {
      appendContent(v, activeChannel)
    } else if (!p) {
      appendContent(v, activeChannel)
    }
  }

  const drain = (chunkText) => {
    buf += chunkText
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (!finished) handleLine(line)
    }
  }

  try {
    while (!finished) {
      const { done, value } = await reader.read()
      if (done) break
      drain(decoder.decode(value, { stream: true }))
    }
    drain(decoder.decode())
    if (!finished && buf.trim()) handleLine(buf.replace(/\r$/, ''))
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* ignore */
    }
  }
  return { text, thinking, messageId }
}

async function completion(token, sessionId, prompt, fileIds, { thinkingEnabled = false, searchEnabled = false } = {}) {
  const pow = await powHeader(token, '/api/v0/chat/completion')
  const body = {
    chat_session_id: sessionId,
    parent_message_id: null,
    model_type: 'default',
    prompt,
    ref_file_ids: fileIds,
    thinking_enabled: !!thinkingEnabled,
    search_enabled: !!searchEnabled,
    action: null,
    preempt: false,
  }
  let res
  try {
    res = await fetch(`${HOST}/api/v0/chat/completion`, {
      method: 'POST',
      headers: { ...authHeaders(token, pow), 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300000),
    })
  } catch (e) {
    throw new DsvError(`请求视觉问答失败: ${e?.message || e}`)
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new DsvError(`视觉问答 HTTP ${res.status}: ${t.slice(0, 200)}`)
  }
  const ctype = res.headers.get('content-type') || ''
  if (!ctype.includes('text/event-stream')) {
    // 上游偶尔会直接返回 JSON 错误体
    const t = await res.text().catch(() => '')
    let j = null
    try {
      j = JSON.parse(t)
    } catch {
      /* ignore */
    }
    const msg = j?.msg || j?.data?.biz_msg || t.slice(0, 200)
    if (j?.code === 40003) throw new NotLoggedInError(`DeepSeek 网页版登录已失效（${msg}）`)
    throw new DsvError(`视觉问答返回异常（${ctype || '无 content-type'}）: ${msg}`)
  }
  return readCompletionStream(res)
}

/**
 * 核心入口：把一张本地图片发给 DeepSeek 网页版问 content，拿到回答后删掉那个会话。
 *
 * @param {string} imagePath 本地图片路径（png/jpg/jpeg/webp/gif/bmp）
 * @param {string} [question] 想问什么；空 = 默认「描述这张图片里有什么」
 * @param {{thinking?: boolean, token?: string}} [opts]
 * @returns {Promise<{text:string, thinking:string, sessionId:string, deleted:boolean,
 *                    elapsedMs:number, image:string, messageId:any}>}
 */
export async function askImage(imagePath, question = '', opts = {}) {
  const token = opts.token || readToken()
  if (!token) throw new NotLoggedInError(`DeepSeek 网页版未登录（找不到令牌文件 ${TOKEN_FILE}）`)
  const img = await loadImage(imagePath)
  const prompt = (question || '').trim() || DEFAULT_QUESTION
  const startedAt = Date.now()

  let sessionId = null
  let result = null
  let failure = null
  try {
    sessionId = await createSession(token)
    let fileId = await uploadFile(token, img)
    await waitForFilesReady(token, [fileId])
    fileId = (await forkFilesForModel(token, [fileId], 'default'))[0]
    await waitForFilesReady(token, [fileId])
    result = await completion(token, sessionId, prompt, [fileId], {
      thinkingEnabled: !!opts.thinking,
      searchEnabled: false,
    })
  } catch (e) {
    failure = e
  }

  // 无论是成功、失败还是抛错，都把这一个会话删掉
  let deleted = false
  if (sessionId) deleted = await deleteSession(token, sessionId)

  if (failure) {
    const err = failure instanceof DsvError ? failure : new DsvError(String(failure?.message || failure))
    err.sessionId = sessionId
    err.deleted = deleted
    throw err
  }

  const text = (result.text || '').trim()
  if (!text) {
    const err = new DsvError('DeepSeek 返回了空回答（可能被风控或模型异常）')
    err.sessionId = sessionId
    err.deleted = deleted
    throw err
  }
  return {
    text,
    thinking: (result.thinking || '').trim(),
    sessionId,
    deleted,
    elapsedMs: Date.now() - startedAt,
    image: img.abs,
    messageId: result.messageId,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--email') out.email = argv[++i]
    else if (a === '--mobile') out.mobile = argv[++i]
    else if (a === '--area-code') out.areaCode = argv[++i]
    else if (a === '--password') out.password = argv[++i]
    else if (a === '--token') out.token = argv[++i]
    else if (a === '--thinking') out.thinking = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else out._.push(a)
  }
  return out
}

const USAGE = `用法：
  node dsvision.mjs status                      看登录状态
  node dsvision.mjs login                       交互登录（邮箱/手机号 + 密码）
  node dsvision.mjs login --token <userToken>   直接存 chat.deepseek.com 的 userToken
  node dsvision.mjs login --email <邮箱> --password <密码>
  node dsvision.mjs login --mobile <手机号> --password <密码>
  node dsvision.mjs logout                      删掉本地令牌
  node dsvision.mjs ask <图片路径> [问题] [--thinking] [--json]
  node dsvision.mjs selfcheck                   离线自检（wasm 求 PoW + wasm 文件存在）

说明：每次 ask 都会新建一个 chat.deepseek.com 会话，问完立刻自动删除。`

async function hiddenQuestion(promptText) {
  return new Promise((resolve) => {
    const stdin = process.stdin
    const stdout = process.stdout
    stdout.write(promptText)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup()
          stdout.write('\n')
          resolve(value)
          return
        }
        if (ch === '\u0003') {
          cleanup()
          stdout.write('\n')
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length) value = value.slice(0, -1)
        } else if (ch >= ' ') {
          value += ch
        }
      }
    }
    const cleanup = () => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
    }
    stdin.on('data', onData)
  })
}

async function cli() {
  const args = parseArgs(process.argv.slice(2))
  const cmd = args._[0]
  if (args.help || !cmd) {
    console.log(USAGE)
    return
  }

  if (cmd === 'status') {
    const st = await checkLogin()
    if (args.json) {
      console.log(JSON.stringify(st, null, 2))
    } else if (st.loggedIn) {
      console.log(`已登录 DeepSeek 网页版：${st.tokenMasked}${st.label ? `（${st.label}）` : ''}`)
      console.log(`令牌文件：${st.tokenFile}`)
    } else {
      console.log(`未登录（${st.reason}${st.message ? ': ' + st.message : ''}）`)
      console.log(st.hint)
    }
    process.exitCode = st.loggedIn ? 0 : 2
    return
  }

  if (cmd === 'login') {
    if (args.token) {
      await saveToken(args.token, { from: 'manual' })
      const st = await checkLogin(args.token)
      if (!st.loggedIn) {
        console.log(`令牌已保存，但验证失败：${st.message || st.reason}`)
        console.log(st.hint || '')
        process.exitCode = 1
        return
      }
      console.log(`登录成功：${st.tokenMasked}${st.label ? `（${st.label}）` : ''}`)
      return
    }
    let { email, mobile, areaCode, password } = args
    if (!email && !mobile) {
      console.log('用 chat.deepseek.com 的账号登录（只保存得到的令牌，不保存密码）')
      const acc = (await questionLinePrompt('邮箱或手机号: ')).trim()
      if (acc.includes('@')) email = acc
      else mobile = acc
    }
    if (!password) password = await hiddenQuestion('密码（不回显）: ')
    const r = await loginWithPassword({ email, mobile, areaCode, password })
    console.log(`登录成功：${r.tokenMasked}（${r.label}）`)
    console.log(`令牌已保存到 ${r.tokenFile}（权限 600）`)
    return
  }

  if (cmd === 'logout') {
    const { writeFileSync } = await import('node:fs')
    if (existsSync(TOKEN_FILE)) {
      writeFileSync(TOKEN_FILE, '')
      console.log(`已清空 ${TOKEN_FILE}`)
    } else {
      console.log('本来就没有令牌文件')
    }
    return
  }

  if (cmd === 'selfcheck') {
    console.log(`ds-web-vision ${VERSION}`)
    console.log(`wasm: ${existsSync(WASM_PATH) ? '存在' : '缺失'} ${WASM_PATH}`)
    const demo = {
      algorithm: 'DeepSeekHashV1',
      challenge: 'b0000b22959bad0cc1ecbbfa07f97191b20332fa10d7341ff9c7ba6e7ed927f1',
      salt: 'dde3ed472be5a2494ee0',
      difficulty: 144000,
      expire_at: 1777057596443,
      signature: 'test',
    }
    const t0 = Date.now()
    const answer = await solvePow(demo)
    console.log(`PoW 求解: OK（answer=${answer}，耗时 ${Date.now() - t0}ms）`)
    const st = await checkLogin()
    console.log(st.loggedIn ? `登录状态: 已登录 ${st.tokenMasked}` : `登录状态: 未登录（${st.reason}）`)
    return
  }

  if (cmd === 'ask') {
    const image = args._[1]
    if (!image) {
      console.error('缺少图片路径\n' + USAGE)
      process.exitCode = 2
      return
    }
    const q = args._.slice(2).join(' ').trim()
    try {
      const r = await askImage(image, q, { thinking: !!args.thinking })
      if (args.json) {
        console.log(JSON.stringify({ ok: true, ...r }, null, 2))
      } else {
        console.log(r.text)
        console.log(`\n（DeepSeek 网页会话 ${r.sessionId} 已删除：${r.deleted ? '是' : '否'}；耗时 ${(r.elapsedMs / 1000).toFixed(1)}s）`)
      }
    } catch (e) {
      if (args.json) {
        console.log(JSON.stringify({ ok: false, error: e.message, code: e.name }, null, 2))
      } else {
        console.error(e instanceof NotLoggedInError ? e.message + '\n' + loginHint() : `失败：${e.message}`)
      }
      process.exitCode = 1
    }
    return
  }

  console.error(`未知命令：${cmd}\n\n${USAGE}`)
  process.exitCode = 2
}

function questionLinePrompt(text) {
  return new Promise((resolve) => {
    process.stdout.write(text)
    import('node:readline').then(({ createInterface }) => {
      const r = createInterface({ input: process.stdin, output: process.stdout })
      r.question('', (ans) => {
        r.close()
        resolve(ans)
      })
    })
  })
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  cli().catch((e) => {
    console.error(e?.stack || e)
    process.exitCode = 1
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP 工具封装（server.mjs 用）
// ─────────────────────────────────────────────────────────────────────────────

const _str = (description) => ({ type: 'string', description })

export function createDsVisionTools() {
  return [
    {
      name: 'vision_ask',
      description:
        '把一张本地图片发给 DeepSeek 免费网页版（chat.deepseek.com）的视觉模型，问它图片里有什么，返回回答。' +
        '**当 read / read_image 读不了图、模型没有识图能力时调用**：image_path 传本地图片路径，question 传想问的' +
        '（不传 = 让它描述图片内容）。每次新建一个网页会话，问完自动删除。需要本机已登录' +
        '（vision_status 查状态，vision_login 可传手机号/邮箱+密码登录）。',
      inputSchema: {
        type: 'object',
        properties: {
          image_path: _str('本地图片路径，png/jpg/jpeg/webp/gif/bmp'),
          question: _str('想问图片的什么；省略 = 描述图片内容'),
          maxChars: { type: 'integer', description: '回答最多返回多少字符，默认 12000，最高 24000' },
        },
        required: ['image_path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      async run(a) {
        const image = typeof a?.image_path === 'string' ? a.image_path.trim() : ''
        if (!image) return { ok: false, text: '缺 image_path：传本地图片路径。' }
        const question = typeof a?.question === 'string' ? a.question.trim() : ''
        try {
          const r = await askImage(image, question)
          const answer = clipAnswer(r.text, a?.maxChars)
          return {
            ok: true,
            text: `${answer}\n\n—— 来自 DeepSeek 网页版（会话 ${r.sessionId} 已自动删除：${r.deleted ? '是' : '否'}）`,
          }
        } catch (e) {
          if (e instanceof NotLoggedInError) return { ok: false, text: `识图失败：${e.message}\n${loginHint()}` }
          return { ok: false, text: `识图失败：${e?.message || e}` }
        }
      },
    },
    {
      name: 'vision_status',
      description: '检查 DeepSeek 网页版是否已登录（vision_ask 是否可用）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      async run() {
        const st = await checkLogin()
        if (st.loggedIn) {
          return {
            ok: true,
            text: `DeepSeek 网页版已登录（${st.tokenMasked}${st.label ? '，' + st.label : ''}），vision_ask 可用。`,
          }
        }
        return {
          ok: true,
          text: `DeepSeek 网页版未登录（${st.reason}${st.message ? '：' + st.message : ''}）。\n${st.hint}\n令牌文件：${TOKEN_FILE}`,
        }
      },
    },
    {
      name: 'vision_login',
      description:
        '用 DeepSeek 网页版（chat.deepseek.com）的手机号/邮箱 + 密码登录，成功后把令牌存到 ~/.ds_web_token.json（只存令牌，不存密码）。',
      inputSchema: {
        type: 'object',
        properties: {
          mobile: _str('手机号（不带区号）'),
          email: _str('邮箱（和手机号二选一）'),
          area_code: _str('手机号区号，默认 +86'),
          password: _str('密码'),
        },
        required: ['password'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      async run(a) {
        const password = typeof a?.password === 'string' ? a.password : ''
        const mobile = typeof a?.mobile === 'string' ? a.mobile.trim() : ''
        const email = typeof a?.email === 'string' ? a.email.trim() : ''
        if (!password || (!mobile && !email)) return { ok: false, text: '需要密码，以及手机号或邮箱。' }
        try {
          const r = await loginWithPassword({ mobile, email, areaCode: a?.area_code || '+86', password })
          return {
            ok: true,
            text: `登录成功：${r.tokenMasked}${r.label ? '（' + r.label + '）' : ''}\n令牌已保存到 ${r.tokenFile}（权限 600）`,
          }
        } catch (e) {
          return { ok: false, text: `登录失败：${e?.message || e}` }
        }
      },
    },
  ]
}

/** install.mjs 用：报告当前能不能用、缺什么。 */
export function describeDsVision() {
  return { tokenFile: TOKEN_FILE, loggedIn: !!readToken(), wasm: existsSync(WASM_PATH) }
}
