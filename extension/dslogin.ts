/**
 * dslogin.ts —— Pi 扩展：/dslogin 登录 DeepSeek 免费网页版（给识图用）。
 *
 *   /dslogin <手机号或邮箱> <密码>          直接调登录接口，成功后把令牌存到 ~/.ds_web_token.json
 *   /dslogin <手机号或邮箱> <密码> agent    不直接登录，把账号密码发到一个新会话，让那边的 agent 帮忙登录
 *
 * 令牌与 lib/dsvision.mjs（MCP 的 vision_ask）共用：~/.ds_web_token.json（权限 600，只存令牌不存密码）。
 * 扩展装在 ~/.pi/agent/extensions/dslogin/index.ts，不能相对 import 仓库 lib，所以这里自包含。
 */
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"

const HOME = homedir()
const TOKEN_FILE = path.join(HOME, ".ds_web_token.json")
const HERE_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEVICE_IDS_FILE = path.join(HERE_DIR, "device-ids.json")
const HOST = "https://chat.deepseek.com"

function maskToken(t: string): string {
  if (!t || t.length < 12) return "***"
  return `${t.slice(0, 6)}…${t.slice(-4)}`
}

function iosHeaders(): Record<string, string> {
  const uas = [
    "DeepSeek/2 CFNetwork/1568.100.1 Darwin/24.0.0",
    "DeepSeek/2.1 CFNetwork/1568.100.1 Darwin/24.0.0",
    "DeepSeek/2 CFNetwork/1490.0.4 Darwin/23.4.0",
    "DeepSeek/2 CFNetwork/1410.0.3 Darwin/22.4.0",
    "DeepSeek/2.0 CFNetwork/1568.100.1 Darwin/24.1.0",
    "DeepSeek/2 CFNetwork/1474.4 Darwin/23.2.0",
  ]
  const vers = ["2.0.4", "2.0.2", "2.1.0", "2.0.1", "1.10.1", "2.0.0"]
  const tz = ["28800", "3600", "0", "7200", "32400", "10800", "-14400", "25200"]
  const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)]
  return {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": pick(uas),
    "x-client-bundle-id": "com.deepseek.chat",
    "x-client-locale": "zh_CN",
    "x-client-platform": "ios",
    "x-client-timezone-offset": pick(tz),
    "x-client-version": pick(vers),
    "x-rangers-id": String(Math.floor(1e18 + Math.random() * 9e18)),
  }
}

function pickDeviceId(): string {
  try {
    if (existsSync(DEVICE_IDS_FILE)) {
      const arr = JSON.parse(readFileSync(DEVICE_IDS_FILE, "utf8"))
      if (Array.isArray(arr) && arr.length) return arr[Math.floor(Math.random() * arr.length)] as string
    }
  } catch {
    /* fall through */
  }
  return randomUUID()
}

async function loginWithPassword(
  account: string,
  password: string,
): Promise<{ tokenMasked: string; label: string; tokenFile: string }> {
  const mail = account.includes("@") ? account.trim() : ""
  const tel = mail ? "" : account.trim()
  if (!password) throw new Error("缺少密码")
  if (!mail && !tel) throw new Error("需要手机号或邮箱")
  const payload = {
    password,
    os: "ios",
    device_id: pickDeviceId(),
    email: mail,
    mobile: tel,
    area_code: mail ? "" : "+86",
  }
  const res = await fetch(`${HOST}/api/v0/users/login`, {
    method: "POST",
    headers: iosHeaders(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  })
  const text = await res.text()
  let j: any
  try {
    j = JSON.parse(text)
  } catch {
    throw new Error(`登录接口返回了非 JSON（HTTP ${res.status}）: ${text.slice(0, 160)}`)
  }
  if (j?.code !== 0 || (j.data?.biz_code ?? 0) !== 0) {
    const msg = j.data?.biz_msg || j.msg || `code=${j.code} biz_code=${j.data?.biz_code}`
    throw new Error(`登录失败：${msg}`)
  }
  const token = j.data?.biz_data?.user?.token || j.data?.biz_data?.token
  if (!token) throw new Error("登录成功但响应里没有 token")
  writeFileSync(TOKEN_FILE, JSON.stringify({ token, ts: Date.now(), from: "dslogin", label: account }, null, 2), {
    mode: 0o600,
  })
  try {
    chmodSync(TOKEN_FILE, 0o600)
  } catch {
    /* ignore */
  }
  return { tokenMasked: maskToken(String(token)), label: account, tokenFile: TOKEN_FILE }
}

function usageText(): string {
  return [
    "用法：",
    "  /dslogin <手机号或邮箱> <密码>          直接登录 DeepSeek 网页版（存令牌到 ~/.ds_web_token.json）",
    "  /dslogin <手机号或邮箱> <密码> agent    把账号密码发给新会话，让那边的 agent 帮忙登录",
    "",
    "登录后 MCP 的 vision_ask 就能把图片交给 DeepSeek 网页版识别（问完自动删会话）。",
  ].join("\n")
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("dslogin", {
    description: "登录 DeepSeek 免费网页版（识图用）：/dslogin 手机号 密码 [agent]",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const parts = (args || "").trim().split(/\s+/).filter(Boolean)
      const useAgent = parts.includes("agent")
      const rest = parts.filter((p) => p !== "agent")
      if (rest.length < 2) {
        ctx.ui.notify(usageText(), "warning")
        return
      }
      const [account, password] = rest

      if (useAgent) {
        const field = account.includes("@") ? "email" : "mobile"
        const text =
          `[dslogin] 帮我登录 DeepSeek 免费网页版（chat.deepseek.com），给识图工具用。\n` +
          `账号：${account}\n密码：${password}\n` +
          `请调用 dsh-bridge 的 MCP 工具 vision_login（参数：${field} = ${JSON.stringify(account)}，password = ${JSON.stringify(password)}）完成登录；` +
          `如果没有这个工具，就用 lib/dsvision.mjs 里的 loginWithPassword 在 Node 里完成登录（令牌存到 ~/.ds_web_token.json）。\n` +
          `登录成功后用 vision_status 确认已登录即可。`
        await ctx.newSession({
          withSession: async (c) => {
            await c.sendUserMessage(text, { expandPromptTemplates: false })
          },
        })
        return
      }

      ctx.ui.notify("正在登录 DeepSeek 网页版…", "info")
      try {
        const r = await loginWithPassword(account, password)
        ctx.ui.notify(`登录成功：${r.tokenMasked}（${r.label}）\n令牌已保存到 ${r.tokenFile}`, "info")
      } catch (e) {
        ctx.ui.notify(`登录失败：${(e as Error)?.message ?? e}`, "error")
      }
    },
  })
}
