/**
 * yunx.ts —— Pi 扩展：把「云析 YunX」的网盘入口做成 /yunx 命令。
 *
 *   /yunx                  看支持的网盘和用法
 *   /yunx open <网盘>      用系统默认浏览器打开该网盘的登录页
 *   /yunx login <网盘>     打开登录页 → 你在浏览器登录完 → 自动从本机浏览器导入 cookie
 *   /yunx status           看本地 cookie 罐状态
 *   /yunx logout [网盘]    清掉该网盘（或全部）cookie
 *   /yunx <网盘>           等价于 /yunx open <网盘>
 *
 * 登录之后怎么解析下载：
 *   解析/直链/下载走 MCP 工具 yunx_resolve / yunx_download（蓝奏云免登录直链），
 *   下载用内置引擎（Range 多段并发 + 断点续传）。
 *
 * 和 lib/yunx.mjs 共用同一个 cookie 罐：~/.pi/yunx/cookies.json（环境变量 YUNX_DIR 可改）。
 * 扩展装到 ~/.pi/agent/extensions/yunx/index.ts 后不能相对 import 仓库里的 lib，
 * 所以这里自包含（网盘表 + cookie 罐 + Windows DPAPI 导入），不依赖任何 npm 包。
 */
import { spawn } from "node:child_process"
import { createDecipheriv } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"

// ── 路径与网盘表（与 lib/yunx.mjs 保持一致）─────────────────────────────────

const HOME = homedir()
const DIR = process.env.YUNX_DIR || path.join(HOME, ".pi", "yunx")
const COOKIE_FILE = path.join(DIR, "cookies.json")

interface PanInfo {
  name: string
  loginUrl: string
  rootKeys: string[]
  needsLogin: boolean
}

const PANS: Record<string, PanInfo> = {
  lanzou: {
    name: "蓝奏云",
    rootKeys: ["lanzou.com", "lanzoux.com", "lanzoui.com", "lanzouw.com", "lanzouy.com", "lanzoun.com"],
    loginUrl: "https://up.woozooo.com/mlogin.php",
    needsLogin: false,
  },
  ilanzou: { name: "蓝奏云优享版", rootKeys: ["ilanzou.com"], loginUrl: "https://www.ilanzou.com/", needsLogin: true },
  quark: { name: "夸克网盘", rootKeys: ["pan.quark.cn"], loginUrl: "https://pan.quark.cn/", needsLogin: true },
  uc: { name: "UC 网盘", rootKeys: ["drive.uc.cn"], loginUrl: "https://drive.uc.cn/", needsLogin: true },
  baidu: { name: "百度网盘", rootKeys: ["pan.baidu.com"], loginUrl: "https://pan.baidu.com/", needsLogin: true },
  xunlei: { name: "迅雷网盘", rootKeys: ["pan.xunlei.com"], loginUrl: "https://pan.xunlei.com/", needsLogin: true },
  pan123: { name: "123 云盘", rootKeys: ["123pan.com", "123684.com", "123865.com"], loginUrl: "https://www.123pan.com/", needsLogin: true },
  pan115: { name: "115 网盘", rootKeys: ["115.com", "115cdn.com"], loginUrl: "https://115.com/", needsLogin: true },
  c139: { name: "139 网盘", rootKeys: ["caiyun.139.com", "yun.139.com"], loginUrl: "https://caiyun.139.com/", needsLogin: true },
  guangya: { name: "光鸭云盘", rootKeys: ["guangyapan.com"], loginUrl: "https://www.guangyapan.com/", needsLogin: true },
}

const SUBS = ["open", "login", "status", "logout", "list"] as const
type Sub = (typeof SUBS)[number]

const SUB_DESC: Record<Sub, string> = {
  open: "用系统默认浏览器打开该网盘登录页",
  login: "打开登录页，登录完成后自动从本机浏览器导入 cookie",
  status: "看本地 cookie 罐状态",
  logout: "清掉该网盘（或全部）cookie",
  list: "列出支持的网盘",
}

// ── cookie 罐（与 lib/yunx.mjs 同结构：{ 网盘: { name: value } }）────────────

type Jar = Record<string, Record<string, string>>

function loadJar(): Jar {
  if (!existsSync(COOKIE_FILE)) return {}
  try {
    return (JSON.parse(readFileSync(COOKIE_FILE, "utf8")) as Jar) || {}
  } catch {
    return {}
  }
}

function saveJar(jar: Jar): void {
  mkdirSync(DIR, { recursive: true })
  writeFileSync(COOKIE_FILE, JSON.stringify(jar, null, 2), { mode: 0o600 })
}

// ── 用系统默认浏览器打开 ─────────────────────────────────────────────────────

function openInBrowser(url: string): Promise<{ ok: boolean }> {
  return new Promise((resolve) => {
    let cmd: string
    let args: string[]
    if (process.platform === "win32") {
      cmd = "cmd"
      // start 的第一个引号参数会被当成窗口标题，所以先给个空标题
      args = ["/c", "start", "", url]
    } else if (process.platform === "darwin") {
      cmd = "open"
      args = [url]
    } else {
      cmd = "xdg-open"
      args = [url]
    }
    try {
      const p = spawn(cmd, args, { detached: true, stdio: "ignore" })
      p.on("error", () => resolve({ ok: false }))
      p.unref()
      resolve({ ok: true })
    } catch {
      resolve({ ok: false })
    }
  })
}

// ── Windows 浏览器 Cookie 导入（DPAPI + AES-256-GCM + node:sqlite）──────────

function chromiumRoots(): { name: string; profileRoot: string }[] {
  const local = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local")
  const roaming = process.env.APPDATA || path.join(HOME, "AppData", "Roaming")
  return [
    { name: "Chrome", profileRoot: path.join(local, "Google", "Chrome", "User Data") },
    { name: "Edge", profileRoot: path.join(local, "Microsoft", "Edge", "User Data") },
    { name: "Brave", profileRoot: path.join(local, "BraveSoftware", "Brave-Browser", "User Data") },
    { name: "Chromium", profileRoot: path.join(local, "Chromium", "User Data") },
    { name: "Chrome(roaming)", profileRoot: path.join(roaming, "Google", "Chrome", "User Data") },
  ]
}

function listProfiles(): { browser: string; profileRoot: string; profile: string; cookiePath: string }[] {
  const out: { browser: string; profileRoot: string; profile: string; cookiePath: string }[] = []
  for (const b of chromiumRoots()) {
    if (!existsSync(b.profileRoot)) continue
    let entries: string[]
    try {
      entries = readdirSync(b.profileRoot)
    } catch {
      continue
    }
    for (const e of entries) {
      if (e === "Default" || /^Profile \d+$/.test(e) || e === "Guest Profile" || e === "System Profile") {
        const cookiePath = path.join(b.profileRoot, e, "Network", "Cookies")
        if (existsSync(cookiePath)) out.push({ browser: b.name, profileRoot: b.profileRoot, profile: e, cookiePath })
      }
    }
  }
  return out
}

function psJson(script: string): Promise<{ ok: boolean; data: unknown; error: string }> {
  return new Promise((resolve) => {
    const ps = process.platform === "win32" ? "powershell.exe" : "pwsh"
    const p = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true })
    let out = ""
    let err = ""
    p.stdout.on("data", (d) => (out += d))
    p.stderr.on("data", (d) => (err += d))
    p.on("error", () => resolve({ ok: false, data: null, error: "powershell not found" }))
    p.on("close", (code) => {
      const txt = out.trim()
      let data: unknown = null
      try {
        data = txt ? JSON.parse(txt) : null
      } catch {
        data = txt
      }
      resolve({ ok: code === 0, data, error: err.trim() })
    })
  })
}

/** DPAPI 解 Local State 里的 os_crypt.encrypted_key → 32 字节 AES key（base64）。 */
async function dpapiUserKey(profileRoot: string): Promise<{ ok: boolean; key?: string; error?: string }> {
  const localState = path.join(profileRoot, "Local State")
  if (!existsSync(localState)) return { ok: false, error: "没有 Local State" }
  let encKeyB64 = ""
  try {
    const ls = JSON.parse(readFileSync(localState, "utf8")) as { os_crypt?: { encrypted_key?: string } }
    encKeyB64 = ls?.os_crypt?.encrypted_key || ""
  } catch (e) {
    return { ok: false, error: "Local State 解析失败：" + (e as Error).message }
  }
  if (!encKeyB64) return { ok: false, error: "os_crypt.encrypted_key 缺失" }
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $raw=[Convert]::FromBase64String('${encKeyB64.replace(/'/g, "''")}')
    $data=$raw[5..($raw.Length-1)]
    $plain=[System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Convert]::ToBase64String($plain)
  `
  const r = await psJson(script)
  if (!r.ok) return { ok: false, error: r.error || "DPAPI 解密失败" }
  return { ok: true, key: String(r.data || "").trim() }
}

/** 解密一条 encrypted_value（v10/v11 + AES-256-GCM）。 */
function decryptValue(encBuf: Buffer, userKeyB64: string, hostKey: string): { ok: boolean; value?: string; error?: string } {
  const key = Buffer.from(userKeyB64, "base64")
  const prefix = encBuf.subarray(0, 3).toString("ascii")
  if (prefix !== "v10" && prefix !== "v11") return { ok: false, error: "旧版加密前缀" }
  const payload = encBuf.subarray(3)
  if (payload.length < 28) return { ok: false, error: "密文太短" }
  const nonce = payload.subarray(0, 12)
  const tag = payload.subarray(payload.length - 16)
  const ciphertext = payload.subarray(12, payload.length - 16)
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce)
    decipher.setAuthTag(tag)
    if (hostKey) decipher.setAAD(Buffer.from(hostKey))
    const out = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return { ok: true, value: out.toString("utf8") }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

interface CookieRow {
  host_key: string
  name: string
  value: string
  encrypted_value: Uint8Array | Buffer | null
}

/** 用 node:sqlite 读某 profile 里匹配目标网盘域名的 cookie。 */
async function readCookiesFromDb(cookiePath: string, pan: PanInfo): Promise<{ rows: CookieRow[]; tmp: string }> {
  // 用 createRequire 同步拿 node:sqlite，避免 TS 找不到模块类型
  let DatabaseSync: any
  try {
    DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync
  } catch {
    throw new Error("当前 Node 不带 node:sqlite（需 Node 22+），无法读取浏览器 Cookie")
  }
  // 浏览器开着时 Cookie 库被独占锁定，先复制一份再读
  const tmp = path.join(tmpdir(), `yunx-cookies-${Date.now()}-${Math.random().toString(16).slice(2)}.db`)
  writeFileSync(tmp, readFileSync(cookiePath))
  const db = new DatabaseSync(tmp, { readOnly: true })
  let rows: CookieRow[] = []
  try {
    rows = db
      .prepare("SELECT host_key, name, value, encrypted_value FROM cookies")
      .all() as CookieRow[]
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  const hits = rows.filter((r) => {
    const host = String(r.host_key || "").toLowerCase()
    return pan.rootKeys.some((root) => host === root || host.endsWith("." + root) || host.endsWith(root))
  })
  return { rows: hits, tmp }
}

async function importCookies(panKey: string): Promise<{ ok: boolean; browser?: string; profile?: string; cookies?: Record<string, string>; error?: string }> {
  const pan = PANS[panKey]
  if (!pan) return { ok: false, error: `未知网盘：${panKey}` }
  if (process.platform !== "win32") {
    return { ok: false, error: "自动导入目前只支持 Windows（DPAPI）；其它平台请在浏览器复制 cookie 后用 MCP 工具 yunx_login 手动粘贴。" }
  }
  const profiles = listProfiles()
  if (!profiles.length) return { ok: false, error: "没找到 Chrome / Edge / Brave 的 profile" }
  let lastErr = ""
  for (const prof of profiles) {
    let tmp = ""
    try {
      const res = await readCookiesFromDb(prof.cookiePath, pan)
      tmp = res.tmp
      if (!res.rows.length) continue
      const keyRes = await dpapiUserKey(prof.profileRoot)
      if (!keyRes.ok || !keyRes.key) {
        lastErr = "DPAPI 取 key 失败：" + (keyRes.error || "")
        continue
      }
      const cookies: Record<string, string> = {}
      for (const r of res.rows) {
        if (r.value) {
          cookies[r.name] = r.value
          continue
        }
        if (r.encrypted_value) {
          const dec = decryptValue(Buffer.from(r.encrypted_value as Uint8Array), keyRes.key, r.host_key)
          if (dec.ok && dec.value !== undefined) cookies[r.name] = dec.value
          else lastErr = dec.error || lastErr
        }
      }
      if (Object.keys(cookies).length) {
        const jar = loadJar()
        jar[panKey] = { ...(jar[panKey] || {}), ...cookies }
        saveJar(jar)
        return { ok: true, browser: prof.browser, profile: prof.profile, cookies }
      }
    } catch (e) {
      lastErr = (e as Error).message
    } finally {
      if (tmp) {
        try {
          rmSync(tmp)
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { ok: false, error: "没从任何浏览器里读到该网盘的 cookie。" + (lastErr ? `（${lastErr}）` : "") }
}

// ── 命令 ─────────────────────────────────────────────────────────────────────

function panListText(): string {
  const jar = loadJar()
  const lines = Object.entries(PANS).map(([k, p]) => {
    const n = Object.keys(jar[k] || {}).length
    return `  ${k.padEnd(8)} ${p.name.padEnd(10)} ${p.needsLogin ? "需登录" : "免登录"}${n ? `  cookie:${n}` : ""}`
  })
  return lines.join("\n")
}

function usageText(): string {
  return (
    "用法：\n" +
    "  /yunx                  看支持的网盘\n" +
    "  /yunx open <网盘>      用系统默认浏览器打开登录页\n" +
    "  /yunx login <网盘>     打开登录页 → 登录后自动导入 cookie\n" +
    "  /yunx status           看 cookie 罐状态\n" +
    "  /yunx logout [网盘]    清掉该网盘（或全部）cookie\n" +
    "  /yunx <网盘>           等价于 /yunx open <网盘>\n\n" +
    "支持的网盘：\n" +
    panListText()
  )
}

async function openPan(panKey: string, ctx: ExtensionCommandContext): Promise<void> {
  const pan = PANS[panKey]
  if (!pan) {
    ctx.ui.notify(`未知网盘：${panKey}\n可用：${Object.keys(PANS).join(" / ")}`, "warning")
    return
  }
  const r = await openInBrowser(pan.loginUrl)
  if (!r.ok) {
    ctx.ui.notify(`没能打开系统浏览器。请手动打开：${pan.loginUrl}`, "error")
    return
  }
  ctx.ui.notify(
    `已用系统默认浏览器打开 ${pan.name} 登录页：${pan.loginUrl}\n` +
      `登录完成后执行 /yunx login ${panKey} 导入 cookie；` +
      `之后直接发分享链接给我，我用 yunx_download 解析下载。` +
      (pan.needsLogin ? "" : "\n（蓝奏云分享链接免登录也能直接解析）"),
    "info"
  )
}

async function loginPan(panKey: string, ctx: ExtensionCommandContext): Promise<void> {
  const pan = PANS[panKey]
  if (!pan) {
    ctx.ui.notify(`未知网盘：${panKey}\n可用：${Object.keys(PANS).join(" / ")}`, "warning")
    return
  }
  const r = await openInBrowser(pan.loginUrl)
  if (!r.ok) {
    ctx.ui.notify(`没能打开系统浏览器。请手动打开：${pan.loginUrl}`, "error")
    return
  }
  if (!ctx.hasUI) {
    ctx.ui.notify("当前没有交互界面，请在浏览器登录后用 MCP 工具 yunx_login 导入 cookie。", "info")
    return
  }
  const yes = await ctx.ui.confirm(
    `${pan.name} 登录页已打开`,
    `在浏览器里完成登录后点「确认」，我会从本机 Chrome/Edge 导入 ${pan.name} 的 cookie。`
  )
  if (!yes) {
    ctx.ui.notify("已取消，cookie 没动。", "info")
    return
  }
  const res = await importCookies(panKey)
  if (res.ok) {
    ctx.ui.notify(
      `已从 ${res.browser}（${res.profile}）导入 ${pan.name} 的 ${Object.keys(res.cookies || {}).length} 个 cookie。\n罐：${COOKIE_FILE}`,
      "info"
    )
    return
  }
  ctx.ui.notify(
    `自动导入没成功：${res.error}\n` +
      `可让 agent 调用 MCP 工具 yunx_login（mode=paste 粘贴 cookie），或再试一次。`,
    "error"
  )
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("yunx", {
    description: "网盘入口：open <网盘> 开登录页 / login <网盘> 登录并导入 cookie / status / logout",
    getArgumentCompletions: (prefix: string) => {
      const p = (prefix || "").trim()
      const parts = p.split(/\s+/).filter(Boolean)
      const panItems = Object.entries(PANS).map(([k, v]) => ({
        value: k,
        label: k,
        description: `${v.name}${v.needsLogin ? "（需登录）" : "（免登录）"}`,
      }))
      if (parts.length <= 1) {
        const subItems = SUBS.map((s) => ({ value: s, label: s, description: SUB_DESC[s] }))
        const head = parts[0] || ""
        const items = [...subItems, ...panItems].filter((i) => i.value.startsWith(head))
        return items.length ? items : null
      }
      const head = parts.slice(0, -1).join(" ")
      const tail = parts[parts.length - 1]
      const items = panItems
        .filter((i) => i.value.startsWith(tail))
        .map((i) => ({ ...i, value: `${head} ${i.value}` }))
      return items.length ? items : null
    },

    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const parts = (args || "").trim().split(/\s+/).filter(Boolean)
      const sub = (parts[0] || "").toLowerCase()
      const target = (parts[1] || "").toLowerCase()

      // 无参数 / list / help：看清单
      if (!sub || sub === "list" || sub === "help" || sub === "?") {
        ctx.ui.notify(usageText(), "info")
        return
      }

      if (sub === "status") {
        ctx.ui.notify(`cookie 罐：${COOKIE_FILE}\n${panListText()}`, "info")
        return
      }

      if (sub === "open" || sub === "login") {
        if (!target) {
          ctx.ui.notify(`要跟一个网盘名，例如 /yunx ${sub} lanzou\n可用：${Object.keys(PANS).join(" / ")}`, "warning")
          return
        }
        if (sub === "open") await openPan(target, ctx)
        else await loginPan(target, ctx)
        return
      }

      if (sub === "logout") {
        const jar = loadJar()
        if (!target) {
          if (ctx.hasUI) {
            const yes = await ctx.ui.confirm("清空全部 cookie？", `会清掉 ${COOKIE_FILE} 里所有网盘的 cookie。`)
            if (!yes) {
              ctx.ui.notify("已取消。", "info")
              return
            }
          }
          saveJar({})
          ctx.ui.notify("已清空所有网盘的 cookie。", "info")
          return
        }
        if (!jar[target]) {
          ctx.ui.notify(`${PANS[target]?.name || target} 本来就没存 cookie。`, "info")
          return
        }
        delete jar[target]
        saveJar(jar)
        ctx.ui.notify(`已清掉 ${PANS[target]?.name || target} 的 cookie。`, "info")
        return
      }

      // 直接把网盘名当 open 用
      if (PANS[sub]) {
        await openPan(sub, ctx)
        return
      }

      ctx.ui.notify(`未知子命令：${sub}\n\n${usageText()}`, "warning")
    },
  })
}
