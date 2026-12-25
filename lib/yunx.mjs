/**
 * yunx.mjs —— 把「云析 YunX」的网盘解析 + 高速下载能力接进 packet。
 *
 * 干什么：
 *   1) 网盘注册表（rootKey / 名称 / 主域 / 登录页）
 *   2) 本地 Cookie 罐（~/.pi/yunx/cookies.json，按网盘分组，chmod 600）
 *   3) /yunx open 用系统默认浏览器打开登录页，登录后从本机 Chromium 系浏览器的
 *      Cookie 库 + DPAPI 解密自动导入（Windows 优先）
 *   4) 分享链接解析：蓝奏云/蓝奏云优享版免登录直接拿直链（用 cookie 罐）；
 *      支持自定义直链提供者（把同构的网盘解析逻辑接进来）
 *   5) MCP 工具：yunx_login / yunx_list_accounts / yunx_logout /
 *      yunx_resolve / yunx_download
 *
 * 设计取舍：
 *   - 网盘 API 是逆向出来的商业接口，易变。这里只内置一个「蓝奏云」作为能跑通的
 *     参考实现（免登录、分享链接 → 直链），其余网盘由其作者自行实现，
 *     或用 yunx_set_resolver 注册自定义解析器，不要把逆向细节硬写死在这。
 *   - 本机浏览器 Cookie 导入用 node:sqlite（Node 22+ 内置）直接读 Cookie 库；
 *     解密仅覆盖 Windows DPAPI（Chromium v80+ DPAPI 规则、v10/v11 前缀）。
 *     macOS Keychain / Linux 密钥环不在本文件范围（会给出明确提示）。
 *   - 下载不在这里重写一遍：直链交给 lib/download.mjs（Range 多段并发 + 续传），
 *     yunx_download 只是「解析 + 带 cookie/header 调用下载器」的胶水。
 */
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'

import { startDownload, human } from './download.mjs'

const HOME = os.homedir()
const YUNX_DIR = process.env.YUNX_DIR || path.join(HOME, '.pi', 'yunx')
const COOKIE_FILE = path.join(YUNX_DIR, 'cookies.json')

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'

// ─────────────────────────────────────────────────────────────────────────────
// 网盘注册表
//   只写「登录入口 + 域名」这些稳定信息；具体解析放在 RESOLVERS 里按 key 查。
// ─────────────────────────────────────────────────────────────────────────────

export const PANS = {
  lanzou: {
    name: '蓝奏云',
    rootKeys: ['lanzou.com', 'lanzoux.com', 'lanzoui.com', 'lanzouw.com', 'lanzouy.com', 'lanzoun.com'],
    loginUrl: 'https://up.woozooo.com/mlogin.php',
    needsLogin: false,
  },
  ilanzou: {
    name: '蓝奏云优享版',
    rootKeys: ['ilanzou.com'],
    loginUrl: 'https://www.ilanzou.com/',
    needsLogin: true,
  },
  quark: { name: '夸克网盘', rootKeys: ['pan.quark.cn'], loginUrl: 'https://pan.quark.cn/', needsLogin: true },
  uc: { name: 'UC 网盘', rootKeys: ['drive.uc.cn'], loginUrl: 'https://drive.uc.cn/', needsLogin: true },
  baidu: { name: '百度网盘', rootKeys: ['pan.baidu.com'], loginUrl: 'https://pan.baidu.com/', needsLogin: true },
  xunlei: { name: '迅雷网盘', rootKeys: ['pan.xunlei.com'], loginUrl: 'https://pan.xunlei.com/', needsLogin: true },
  pan123: { name: '123 云盘', rootKeys: ['123pan.com', '123684.com', '123865.com'], loginUrl: 'https://www.123pan.com/', needsLogin: true },
  pan115: { name: '115 网盘', rootKeys: ['115.com', '115cdn.com'], loginUrl: 'https://115.com/', needsLogin: true },
  c139: { name: '139 网盘', rootKeys: ['caiyun.139.com', 'yun.139.com'], loginUrl: 'https://caiyun.139.com/', needsLogin: true },
  guangya: { name: '光鸭云盘', rootKeys: ['guangyapan.com'], loginUrl: 'https://www.guangyapan.com/', needsLogin: true },
}

/** 从任意 URL 判断属于哪个网盘（返回 key 或 null）。 */
export function detectPan(url) {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
  for (const [key, p] of Object.entries(PANS)) {
    for (const root of p.rootKeys) {
      if (host === root || host.endsWith('.' + root)) return key
    }
  }
  return null
}

// ─────────────────────────────────────────────────────────────────────────────
// Cookie 罐（简单 JSON，按网盘分组）
//   结构：{ "<panKey>": { "<name>": "<value>", ... }, ... }
// ─────────────────────────────────────────────────────────────────────────────

function ensureDir() {
  mkdirSync(YUNX_DIR, { recursive: true })
}

export function loadJar() {
  if (!existsSync(COOKIE_FILE)) return {}
  try {
    return JSON.parse(readFileSync(COOKIE_FILE, 'utf8')) || {}
  } catch {
    return {}
  }
}

export function saveJar(jar) {
  ensureDir()
  writeFileSync(COOKIE_FILE, JSON.stringify(jar, null, 2), { mode: 0o600 })
}

export function getCookies(panKey) {
  return loadJar()[panKey] || {}
}

/** 把 cookie 对象写进罐（覆盖该网盘整组）。 */
export function setCookies(panKey, cookies) {
  const jar = loadJar()
  jar[panKey] = { ...(jar[panKey] || {}), ...cookies }
  saveJar(jar)
  return jar[panKey]
}

/** 序列化成 Cookie 头。 */
export function cookieHeader(cookies) {
  return Object.entries(cookies)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

// ─────────────────────────────────────────────────────────────────────────────
// 系统默认浏览器打开
// ─────────────────────────────────────────────────────────────────────────────

/** 用系统默认浏览器打开 URL（Windows 用 start，macOS 用 open，Linux 用 xdg-open）。 */
export function openInBrowser(url) {
  return new Promise((resolve) => {
    let cmd
    let args
    if (process.platform === 'win32') {
      cmd = 'cmd'
      // 注意：start 的第一个引号参数会被当成窗口标题，所以先给个空标题 ""
      args = ['/c', 'start', '', url]
    } else if (process.platform === 'darwin') {
      cmd = 'open'
      args = [url]
    } else {
      cmd = 'xdg-open'
      args = [url]
    }
    try {
      const p = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      p.on('error', () => resolve({ ok: false }))
      p.unref()
      resolve({ ok: true, opened: url })
    } catch {
      resolve({ ok: false })
    }
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 本机 Chromium 系浏览器 Cookie 读取 + DPAPI 解密（Windows）
//
// Chromium 系（Chrome / Edge / Brave …）把 cookie 存在 <profile>/Network/Cookies
// 的 SQLite 里，encrypted_value 是：
//   v10/v11 前缀 + DPAPI( AES-256-GCM 的 key )
// 其中 AES key 存在 <profile>/Local State 的 os_crypt.encrypted_key，
// 用 DPAPI(CryptUnprotectData) 解出 32 字节 key；再用这个 key 对每条 cookie：
//   payload = v10 bytes 之后的 [nonce(12) || ciphertext || tag(16)]
//   plaintext = AES-256-GCM(key, nonce, ciphertext, aad=cookie域名) → "cookieValue"
//
// 这里不依赖任何 npm 包：SQLite 用 node:sqlite，DPAPI 用 PowerShell 调
// [System.Security.Cryptography.ProtectedData]，AES-GCM 用 node:crypto。
// ─────────────────────────────────────────────────────────────────────────────

function chromiumRoots() {
  const home = HOME
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  return [
    { name: 'Chrome', profileRoot: path.join(local, 'Google', 'Chrome', 'User Data') },
    { name: 'Edge', profileRoot: path.join(local, 'Microsoft', 'Edge', 'User Data') },
    { name: 'Brave', profileRoot: path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data') },
    { name: 'Chromium', profileRoot: path.join(local, 'Chromium', 'User Data') },
    { name: 'Chrome(roaming)', profileRoot: path.join(roaming, 'Google', 'Chrome', 'User Data') },
  ]
}

/** 列出所有浏览器里存在的 profile（默认 Default + Profile N）。 */
function listProfiles() {
  const out = []
  for (const b of chromiumRoots()) {
    if (!existsSync(b.profileRoot)) continue
    let entries
    try {
      entries = readdirSync(b.profileRoot)
    } catch {
      continue
    }
    for (const e of entries) {
      if (e === 'Default' || /^Profile \d+$/.test(e) || e === 'Guest Profile' || e === 'System Profile') {
        const cookiePath = path.join(b.profileRoot, e, 'Network', 'Cookies')
        if (existsSync(cookiePath)) {
          out.push({ browser: b.name, profileRoot: b.profileRoot, profile: e, cookiePath })
        }
      }
    }
  }
  return out
}

function psJson(script) {
  return new Promise((resolve) => {
    const ps = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
    const p = spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
    })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('error', () => resolve({ ok: false, error: 'powershell not found' }))
    p.on('close', (code) => {
      try {
        resolve({ ok: code === 0, data: JSON.parse(out.trim() || 'null'), error: err.trim() })
      } catch {
        resolve({ ok: code === 0, data: null, error: err.trim() || out.trim() })
      }
    })
  })
}

/** 用 DPAPI 解 Local State 里的 os_crypt.encrypted_key，拿到 32 字节 AES key（base64 返回）。 */
export async function dpapiUserKey(profileRoot) {
  const localState = path.join(profileRoot, 'Local State')
  if (!existsSync(localState)) return { ok: false, error: 'no Local State' }
  let encKeyB64
  try {
    const ls = JSON.parse(readFileSync(localState, 'utf8'))
    encKeyB64 = ls?.os_crypt?.encrypted_key
  } catch (e) {
    return { ok: false, error: 'bad Local State: ' + e.message }
  }
  if (!encKeyB64) return { ok: false, error: 'os_crypt.encrypted_key missing' }
  const lsPath = localState.replace(/'/g, "''")
  // DPAPI(CryptUnprotectData) 用 .NET ProtectedData；输入是 base64 里去掉前 5 字节 "DPAPI"
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $b64='${encKeyB64}'
    $raw=[Convert]::FromBase64String($b64)
    # 前 5 字节是 "DPAPI" 前缀
    $data=$raw[5..($raw.Length-1)]
    $plain=[System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Convert]::ToBase64String($plain)
  `
  return psJson(script)
}

/** 解密一条 encv（Buffer）→ 明文 cookie 值。返回 {ok, value} 或 {ok:false,error}。 */
function decryptValue(encBuf, userKeyB64, hostKey) {
  const key = Buffer.from(userKeyB64, 'base64')
  const prefix = encBuf.subarray(0, 3).toString('ascii')
  if (prefix !== 'v10' && prefix !== 'v11') {
    // 老版本（无前缀）直接 DPAPI；这里不处理，交给上层忽略
    return { ok: false, error: 'legacy/plain prefix' }
  }
  const payload = encBuf.subarray(3)
  const nonce = payload.subarray(0, 12)
  const tag = payload.subarray(payload.length - 16)
  const ciphertext = payload.subarray(12, payload.length - 16)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(tag)
    // AAD 用域名（Chromium 规则）；不同版本可能是 cookie 的 host_key
    if (hostKey) decipher.setAAD(Buffer.from(hostKey))
    const out = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return { ok: true, value: out.toString('utf8') }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

// 用 node:sqlite 读某 profile 里匹配目标域名的 cookie
async function readCookiesFromDb(cookiePath, panKey) {
  const pan = PANS[panKey]
  if (!pan) return []
  let DatabaseSync
  try {
    ;({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    throw new Error('当前 Node 不带 node:sqlite（需 Node 22+），无法读取浏览器 Cookie')
  }
  // 复制一份再读：浏览器开着时 Cookie 库被独占锁定
  const tmp = path.join(os.tmpdir(), `yunx-cookies-${Date.now()}-${Math.random().toString(16).slice(2)}.db`)
  try {
    writeFileSync(tmp, readFileSync(cookiePath))
  } catch (e) {
    throw new Error('复制 Cookie 库失败（浏览器可能正锁着）: ' + e.message)
  }
  const db = new DatabaseSync(tmp, { readOnly: true })
  let rows = []
  try {
    const stmt = db.prepare(
      'SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure FROM cookies'
    )
    rows = stmt.all()
  } finally {
    try {
      db.close()
    } catch {}
  }
  // 命中目标域名
  const hits = []
  for (const r of rows) {
    const host = String(r.host_key || '').toLowerCase()
    const match = pan.rootKeys.some((root) => host === root || host.endsWith('.' + root) || host.endsWith(root))
    if (match) hits.push(r)
  }
  return { rows: hits, tmp }
}

/**
 * 从本机浏览器导入某网盘的 cookie。
 * @returns {{ok, browser, profile, cookies, error}}
 */
export async function importCookiesFromBrowsers(panKey) {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error:
        '自动导入目前只支持 Windows（DPAPI）。其它平台请在浏览器里复制 cookie 后用 yunx_login 手动粘贴。',
    }
  }
  const profiles = listProfiles()
  if (!profiles.length) return { ok: false, error: '没找到 Chrome / Edge / Brave 的 profile' }

  let lastErr = ''
  for (const prof of profiles) {
    try {
      const { rows, tmp } = await readCookiesFromDb(prof.cookiePath, panKey)
      if (!rows.length) {
        try { (await import('node:fs')).rmSync(tmp) } catch {}
        continue
      }
      const keyRes = await dpapiUserKey(prof.profileRoot)
      if (!keyRes.ok || !keyRes.data) {
        lastErr = 'DPAPI 取 key 失败: ' + (keyRes.error || '')
        continue
      }
      const userKeyB64 = String(keyRes.data).trim()
      const cookies = {}
      for (const r of rows) {
        if (r.value) {
          cookies[r.name] = r.value
          continue
        }
        if (r.encrypted_value) {
          const dec = decryptValue(Buffer.from(r.encrypted_value), userKeyB64, r.host_key)
          if (dec.ok) cookies[r.name] = dec.value
          else lastErr = dec.error || lastErr
        }
      }
      try { (await import('node:fs')).rmSync(tmp) } catch {}
      if (Object.keys(cookies).length) {
        setCookies(panKey, cookies)
        return { ok: true, browser: prof.browser, profile: prof.profile, cookies }
      }
    } catch (e) {
      lastErr = e.message
    }
  }
  return { ok: false, error: '没从任何浏览器里读到该网盘的 cookie。' + (lastErr ? `（${lastErr}）` : '') }
}

// ─────────────────────────────────────────────────────────────────────────────
// 解析器
//   resolve(key, url, {cookies}) → { ok, pan, files:[{name,url,size?}], note?, error? }
//   内置只有蓝奏云（免登录）。其余网盘可用 setResolver 注册自定义实现。
// ─────────────────────────────────────────────────────────────────────────────

const RESOLVERS = new Map()

export function setResolver(panKey, fn) {
  RESOLVERS.set(panKey, fn)
}

/** 内置：蓝奏云（含 lanzou* 各分站）。免登录，分享链接 → 直链。 */
async function resolveLanzou(url, { cookies = {} } = {}) {
  const headers = { 'user-agent': UA }
  const ch = cookieHeader(cookies)
  if (ch) headers.cookie = ch

  // 1) 跟随短链/分站跳到真实分享页
  const page = await fetchText(url, headers)
  if (!page.ok) return { ok: false, error: `打开分享页失败：${page.status || page.error}` }
  const html = page.text

  // 分享被取消 / 链接失效：页面给的是 200 的错误页，早点报清楚
  if (/文件取消分享|来晚啦|文件已被取消|分享已取消/.test(html)) {
    return { ok: false, error: '分享链接已失效（文件被取消分享）。' }
  }
  // 需要提取码：页面上有密码输入框 / 密码提示
  if (/请输入提取码|密码不正确|访问密码/.test(html) && !/href=["'][^"']*\.(?:apk|zip|rar|7z|exe|msi|pdf)/i.test(html)) {
    return { ok: false, error: '这个分享需要提取码（密码）。把提取码带上（或在浏览器里输一次）再试。' }
  }

  // 2) 页面直接给了直链（老版/部分分站）
  const direct = pickDirectLink(html)
  if (direct) {
    return {
      ok: true,
      pan: 'lanzou',
      files: [{ name: guessName(direct), url: direct }],
      note: '页面内直接命中直链（无需登录）',
    }
  }

  // 3) 标准 ajaxm 流程（新版蓝奏云）：
  //    分享页里有 sign / websignkey（JS 变量或 input 隐藏域），
  //    POST https://<host>/ajaxm.php?file=<fileid>
  //      action=downprocess&websign=&websignkey=<k>&sign=<sign>&ves=1
  //    返回 JSON { zt:1, dom:'https://...', url:'/file/xxx' } → 直链 = dom + url
  const host = safeHost(page.url || url)
  const fileid = fileIdFromUrl(page.url || url)
  const sign = extractSign(html)
  if (sign && host) {
    const websignkey = extractWebsignkey(html)
    const ajax = `https://${host}/ajaxm.php?file=${encodeURIComponent(fileid)}`
    const form = { action: 'downprocess', websign: '', websignkey, sign, ves: '1' }
    const r = await postForm(ajax, form, {
      ...headers,
      referer: page.url || url,
      'x-requested-with': 'XMLHttpRequest',
    })
    if (r.ok) {
      const j = parseJsonLoose(r.text)
      if (j && Number(j.zt) === 1) {
        const link = buildLanzouLink(j, host)
        if (link) {
          return {
            ok: true,
            pan: 'lanzou',
            // 注意：ajaxm 返回的 inf 是文件大小（如 "12.5M"），不是文件名，别拿它当名字
            files: [{ name: extractFileName(html) || guessName(link), url: link }],
            note: 'ajaxm.php 流程（免登录）',
          }
        }
      } else if (j && j.msg) {
        return { ok: false, error: `蓝奏云返回失败：${j.msg}` }
      }
      // 返回的可能是夹了 html 的 dom
      const d2 = pickDirectLink(r.text)
      if (d2) return { ok: true, pan: 'lanzou', files: [{ name: guessName(d2), url: d2 }] }
    }
  }

  // 4) 老版 ajax 流程：页面里有现成的 ajaxm.php?... 地址
  const ajaxUrl = pickAjaxUrl(html)
  if (ajaxUrl) {
    const ajaxHeaders = { ...headers, 'x-requested-with': 'XMLHttpRequest', referer: page.url || url }
    const r = await fetchText(ajaxUrl, ajaxHeaders)
    if (r.ok) {
      const d2 = pickDirectLink(r.text)
      if (d2) return { ok: true, pan: 'lanzou', files: [{ name: guessName(d2), url: d2 }] }
      const j = parseJsonLoose(r.text)
      const link = j ? buildLanzouLink(j, safeHost(page.url || url)) : ''
      if (link) return { ok: true, pan: 'lanzou', files: [{ name: guessName(link), url: link }] }
    }
  }

  return {
    ok: false,
    error:
      '蓝奏云页面结构没能自动识别出直链（站点改版、需要验证码或提取码）。' +
      '可先用 yunx_login 导入 cookie 再试，或把该分站的解析用 yunx_set_resolver 自定义。',
  }
}

RESOLVERS.set('lanzou', resolveLanzou)

/** 蓝奏云优享版：需登录，结构不同，先给明确占位提示。 */
RESOLVERS.set('ilanzou', async () => ({
  ok: false,
  error: '蓝奏云优享版解析尚未内置（接口结构不同）。可自行 yunx_set_resolver("ilanzou", fn) 实现。',
}))

// ── 解析辅助 ─────────────────────────────────────────────────────────────────

function pickDirectLink(html) {
  if (!html) return ''
  // href / src / 字符串里带常见文件后缀的绝对 http(s) 链接
  const re = /https?:\/\/[^\s"'<>]+\.(?:apk|zip|rar|7z|exe|msi|pdf|docx?|xlsx?|pptx?|txt|mp4|mkv|mp3|flac|png|jpe?g|gif|iso|dmg|tar|gz)\b[^\s"'<>]*/gi
  const m = html.match(re)
  if (!m) return ''
  // 优先取域名像下载 CDN 的（含 down / cdn / 文件后缀且非广告域）
  const filtered = m.filter((u) => !/\.(css|js)(\?|$)/i.test(u))
  return filtered[0] || ''
}

function pickAjaxUrl(html) {
  if (!html) return ''
  // 常见：ajaxm.php?file=xxx 或 /ajax.php
  const m = /(https?:\/\/[^\s"'<>]*?\/ajaxm?\.php\?[^\s"'<>]+)/i.exec(html)
  if (m) return m[1]
  const rel = /["']([^"']*ajaxm?\.php\?[^"']+)["']/i.exec(html)
  if (rel) {
    try {
      return new URL(rel[1], 'https://www.lanzoux.com').toString()
    } catch {
      return ''
    }
  }
  return ''
}

/** 从页面里抠 sign（JS 变量 / JSON 字段 / 隐藏 input 都试一遍）。 */
function extractSign(html) {
  if (!html) return ''
  const pats = [
    /['"]sign['"]\s*[:=]\s*['"]([^'"]{6,})['"]/i,
    /var\s+sign\s*=\s*['"]([^'"]{6,})['"]/i,
    /name=["']sign["'][^>]*value=["']([^"']{6,})["']/i,
    /id=["']sign["'][^>]*value=["']([^"']{6,})["']/i,
    /value=["']([^"']{6,})["'][^>]*name=["']sign["']/i,
  ]
  for (const re of pats) {
    const m = re.exec(html)
    if (m && m[1]) return m[1]
  }
  return ''
}

/** 从页面里抠 websignkey（新版的必填参数，没有就空串）。 */
function extractWebsignkey(html) {
  if (!html) return ''
  const pats = [
    /['"]websignkey['"]\s*[:=]\s*['"]([^'"]*)['"]/i,
    /var\s+websignkey\s*=\s*['"]([^'"]*)['"]/i,
    /name=["']websignkey["'][^>]*value=["']([^"']*)["']/i,
  ]
  for (const re of pats) {
    const m = re.exec(html)
    if (m) return m[1] || ''
  }
  return ''
}

function safeHost(url) {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** 分享页路径最后一段当 fileid（去掉 .html）。 */
function fileIdFromUrl(url) {
  try {
    const seg = new URL(url).pathname.split('/').filter(Boolean).pop() || ''
    return seg.replace(/\.html?$/i, '')
  } catch {
    return ''
  }
}

function parseJsonLoose(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {}
  // 返回里可能夹了 JSON 片段：从第一个 { 到最后一个 }
  const i = text.indexOf('{')
  const j = text.lastIndexOf('}')
  if (i >= 0 && j > i) {
    try {
      return JSON.parse(text.slice(i, j + 1))
    } catch {}
  }
  return null
}

/** 把 ajaxm 返回的 {dom, url} 拼成完整直链。 */
function buildLanzouLink(j, host) {
  if (!j) return ''
  const dom = String(j.dom || '').replace(/\\\//g, '/').trim()
  const u = String(j.url || '').replace(/\\\//g, '/').trim()
  if (u && /^https?:\/\//i.test(u)) return u
  if (dom && /^https?:\/\//i.test(dom)) {
    if (!u) return dom
    return dom.replace(/\/+$/, '') + (u.startsWith('/') ? u : '/' + u)
  }
  if (dom && u && host) return `https://${host}${dom.startsWith('/') ? dom : '/' + dom}${u.startsWith('/') ? u : '/' + u}`
  if (u && host) return `https://${host}${u.startsWith('/') ? u : '/' + u}`
  return ''
}

/** 从分享页里抠文件名（JS 变量 / <title>）。蓝奏云 ajaxm 返回的 inf 是大小，不是名字。 */
function extractFileName(html) {
  if (!html) return ''
  const pats = [
    /var\s+filename\s*=\s*['"]([^'"]+)['"]/i,
    /['"]filename['"]\s*:\s*['"]([^'"]+)['"]/i,
    /name=["']filename["'][^>]*value=["']([^"']+)["']/i,
    /<title>\s*([^<]+?)\s*<\/title>/i,
  ]
  for (const re of pats) {
    const m = re.exec(html)
    if (m && m[1]) {
      const name = m[1].trim()
      // 排除页面通用标题（不是文件名）
      if (name && !/蓝奏|云存储|lanzou/i.test(name)) return name
    }
  }
  return ''
}

function guessName(url) {
  try {
    const p = new URL(url).pathname
    return decodeURIComponent(p.split('/').filter(Boolean).pop() || 'download')
  } catch {
    return 'download'
  }
}

async function fetchText(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, redirect: 'follow' })
    const text = await res.text()
    return { ok: res.ok, status: res.status, text, url: res.url }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

/** POST 表单（蓝奏云 ajaxm.php 要 form-encoded）。 */
async function postForm(url, form, headers = {}) {
  try {
    const body = new URLSearchParams(form).toString()
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body,
      redirect: 'follow',
    })
    const text = await res.text()
    return { ok: res.ok, status: res.status, text, url: res.url }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}


/**
 * 统一下载入口：解析 → 拿直链 → 带 cookie/header 交给内置下载引擎。
 * @returns {{ok, pan, files, taskId?, error?}}
 */
export async function resolveAndDownload(url, { outDir, filename, cookies, async = true, threads } = {}) {
  const pan = detectPan(url)
  if (!pan) return { ok: false, error: `没识别出网盘（${url}）。先 yunx_list_accounts 看支持哪些。` }
  const fn = RESOLVERS.get(pan)
  if (!fn) {
    return {
      ok: false,
      error: `「${PANS[pan]?.name || pan}」还没有内置解析器。可 yunx_set_resolver("${pan}", fn) 自定义，或告诉我来补。`,
    }
  }
  const useCookies = cookies || getCookies(pan)
  const r = await fn(url, { cookies: useCookies })
  if (!r.ok) return { ok: false, pan, error: r.error }
  if (!r.files || !r.files.length) return { ok: false, pan, error: '解析成功但没有文件' }

  const first = r.files[0]
  const ch = cookieHeader(useCookies)
  const extraHeaders = { referer: url }
  if (ch) extraHeaders.cookie = ch
  const t = startDownload(first.url, {
    outDir,
    filename: filename || first.name,
    threads: threads ?? 8,
    extraHeaders,
  })
  return { ok: true, pan, files: r.files, taskId: t.id, note: r.note, async }
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP 工具
// ─────────────────────────────────────────────────────────────────────────────

const s = (description) => ({ type: 'string', description })

export function createYunxTools() {
  return [
    {
      name: 'yunx_login',
      description:
        '【网盘登录】打开网盘登录页并自动导入 cookie。' +
        'mode=auto（默认）：用系统默认浏览器打开登录页；你在浏览器里登录完成后，调用本工具会自动从本机 Chrome/Edge 读取并解密该网盘的 cookie 存进本地罐。' +
        'mode=paste：把你从浏览器复制的 Cookie 字符串直接存进去（Windows 之外的平台用这个）。' +
        '先去 /yunx open <网盘> 打开页面登录，再来调本工具收 cookie。',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          pan: s('网盘 key：lanzou / quark / uc / baidu / xunlei / pan123 / pan115 / c139 / guangya / ilanzou'),
          mode: { type: 'string', enum: ['auto', 'paste'], description: '默认 auto（从浏览器导入）；paste=手动粘贴' },
          cookie: s('mode=paste 时的完整 Cookie 字符串（name=value; name2=value2）'),
        },
        required: ['pan'],
        additionalProperties: false,
      },
      run: async (a) => {
        const pan = String(a.pan || '').trim()
        if (!PANS[pan]) {
          return { ok: false, text: `未知网盘：${pan}\n可用：${Object.keys(PANS).join(' / ')}` }
        }
        if ((a.mode || 'auto') === 'paste') {
          const cookies = parseCookieString(a.cookie || '')
          if (!Object.keys(cookies).length) return { ok: false, text: 'Cookie 字符串为空或格式不对' }
          setCookies(pan, cookies)
          return { ok: true, text: `已存入 ${PANS[pan].name} 的 ${Object.keys(cookies).length} 个 cookie。` }
        }
        const r = await importCookiesFromBrowsers(pan)
        if (r.ok) {
          return {
            ok: true,
            text: `已从 ${r.browser}（${r.profile}）导入 ${PANS[pan].name} 的 ${Object.keys(r.cookies).length} 个 cookie。\n罐：${COOKIE_FILE}`,
          }
        }
        return {
          ok: false,
          text:
            `没自动导入成功：${r.error}\n` +
            `提示：1) 先在系统默认浏览器里登录该网盘；2) 若浏览器还开着，可稍等或先关掉再试（Cookie 库会被锁）；` +
            `3) 仍不行就 mode=paste 手动粘贴 cookie。`,
        }
      },
    },
    {
      name: 'yunx_list_accounts',
      description: '列出支持的网盘、本地已存 cookie 的状态（有无、cookie 数）、以及哪些已有解析器。',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const jar = loadJar()
        const lines = Object.entries(PANS).map(([k, p]) => {
          const c = jar[k] || {}
          const n = Object.keys(c).length
          const hasResolver = RESOLVERS.has(k)
          return `${hasResolver ? '✅' : '· '} ${k.padEnd(8)} ${p.name.padEnd(10)} cookie:${n ? n + ' 个' : '无'}${p.needsLogin ? '（需登录）' : '（免登录）'}`
        })
        return { ok: true, text: '网盘清单（✅=有内置解析器）：\n' + lines.join('\n') + `\n\nCookie 罐：${COOKIE_FILE}` }
      },
    },
    {
      name: 'yunx_logout',
      description: '清掉某个网盘（或全部）在本机存的 cookie。',
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        type: 'object',
        properties: { pan: s('网盘 key；留空=清全部') },
        additionalProperties: false,
      },
      run: async (a) => {
        const pan = String(a.pan || '').trim()
        const jar = loadJar()
        if (!pan) {
          saveJar({})
          return { ok: true, text: '已清空所有网盘的 cookie。' }
        }
        if (!jar[pan]) return { ok: true, text: `${pan} 本来就没存 cookie。` }
        delete jar[pan]
        saveJar(jar)
        return { ok: true, text: `已清掉 ${PANS[pan]?.name || pan} 的 cookie。` }
      },
    },
    {
      name: 'yunx_resolve',
      description:
        '解析一个网盘分享链接，返回文件名和直链（不下载）。' +
        '蓝奏云免登录直接给直链；其它网盘需先 yunx_login 导入 cookie。' +
        '拿到的直链可直接喂 download_file，或用 yunx_download 一步到位。',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: { url: s('网盘分享链接（可带提取码）') },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (a) => {
        const url = String(a.url || '').trim()
        const pan = detectPan(url)
        if (!pan) return { ok: false, text: `没识别出网盘：${url}` }
        const fn = RESOLVERS.get(pan)
        if (!fn) return { ok: false, text: `「${PANS[pan]?.name || pan}」暂无内置解析器（可 yunx_set_resolver 自定义）。` }
        const r = await fn(url, { cookies: getCookies(pan) })
        if (!r.ok) return { ok: false, text: `解析失败：${r.error}` }
        const lines = r.files.map((f, i) => `${i + 1}. ${f.name}${f.size ? ` (${human(f.size)})` : ''}\n   ${f.url}`)
        return { ok: true, pan, files: r.files, text: `网盘：${PANS[pan].name}\n${lines.join('\n')}${r.note ? `\n（${r.note}）` : ''}` }
      },
    },
    {
      name: 'yunx_download',
      description:
        '【网盘一条龙】解析分享链接 → 拿直链 → 用内置引擎（Range 多段并发 + 续传）下载。' +
        '自动带上该网盘的 cookie。默认后台下载返回 task id，用 download_status 追进度；async=false 则等下载完返回本地路径。',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url: s('网盘分享链接'),
          outDir: s('保存目录，默认下载目录'),
          filename: s('指定文件名'),
          threads: { type: 'number', description: '并发段数，默认 8' },
          async: { type: 'boolean', description: '默认 true=后台；false=等完成' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (a) => {
        const url = String(a.url || '').trim()
        const pan = detectPan(url)
        if (!pan) return { ok: false, text: `没识别出网盘：${url}` }
        const fn = RESOLVERS.get(pan)
        if (!fn) return { ok: false, text: `「${PANS[pan]?.name || pan}」暂无内置解析器。` }
        const r = await fn(url, { cookies: getCookies(pan) })
        if (!r.ok) return { ok: false, text: `解析失败：${r.error}` }
        if (!r.files?.length) return { ok: false, text: '解析成功但没有文件' }
        const first = r.files[0]
        const cookies = getCookies(pan)
        const ch = cookieHeader(cookies)
        const extraHeaders = { referer: url }
        if (ch) extraHeaders.cookie = ch
        const t = startDownload(first.url, {
          outDir: a.outDir,
          filename: a.filename || first.name,
          threads: a.threads ?? 8,
          extraHeaders,
        })
        if (a.async === false) {
          const done = await t.promise
          if (done.ok) return { ok: true, text: `✅ 下载完成\n${done.path}\n${human(done.size)} · ${done.elapsedSec}s` }
          return { ok: false, text: `❌ 下载失败：${done.error}` }
        }
        return { ok: true, taskId: t.id, text: `已开始下载：${first.name}\ntask id = ${t.id}\n用 download_status(id="${t.id}") 追进度。` }
      },
    },
    {
      name: 'yunx_set_resolver',
      description:
        '给某个网盘注册自定义解析器（你能拿到该网盘解析逻辑时用）。' +
        'fn 签名：(url, {cookies}) => Promise<{ok, files:[{name,url,size?}], error?}>。' +
        '本工具用于把不内置的网盘接口接进来——因为禁止在工具里执行任意代码，' +
        '这里只接受一个脚本文件路径（Node 模块或返回上述结构的 JS），由你自行放置。',
      annotations: { readOnlyHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          pan: s('网盘 key'),
          modulePath: s('解析器模块的绝对路径（export default async (url,{cookies})=>({ok,files})）'),
        },
        required: ['pan', 'modulePath'],
        additionalProperties: false,
      },
      run: async (a) => {
        const pan = String(a.pan || '').trim()
        const mp = String(a.modulePath || '').trim()
        if (!PANS[pan]) return { ok: false, text: `未知网盘：${pan}` }
        if (!mp || !existsSync(mp)) return { ok: false, text: `模块不存在：${mp}` }
        try {
          const mod = await import('file://' + mp)
          const fn = mod.default || mod.resolver
          if (typeof fn !== 'function') return { ok: false, text: '模块没有 export default 函数' }
          setResolver(pan, fn)
          return { ok: true, text: `已为 ${PANS[pan].name} 注册自定义解析器：${mp}` }
        } catch (e) {
          return { ok: false, text: `加载失败：${e.message}` }
        }
      },
    },
  ]
}

function parseCookieString(str) {
  const out = {}
  for (const part of String(str).split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k) out[k] = v
  }
  return out
}

export function describeYunx() {
  return {
    pans: Object.keys(PANS),
    dir: YUNX_DIR,
    cookieFile: COOKIE_FILE,
    resolvers: [...RESOLVERS.keys()],
  }
}
