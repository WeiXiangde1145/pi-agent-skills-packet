/**
 * cua-guard.ts —— Pi 扩展：cua 桌面操作的确认闸（默认关）。
 *
 * 为什么曾经需要它：
 *   cua 把鼠标和键盘交给模型。坐标是模型给的，它照做，**不判断该不该点**。
 *   MCP 层拦不住这件事 —— MCP 只负责「把工具给模型」，没有权限概念。
 *   Pi 的 tool_call 事件能拦，所以拦截放在这里。
 *
 * 现在为什么默认不拦：
 *   主人明确要求「不要每次都弹窗」。这道闸的代价是每做一件事就被打断一次，
 *   而人在被打断时不会认真读提示，只会闭眼点允许 —— 那这道闸就只剩噪音。
 *   所以默认放行，把选择权交回去。
 *
 * 但闸没拆，只是默认合上：
 *   想恢复询问，在设置里加一条 JSON（~/.pi/agent/settings.json 或项目 .pi/settings.json）：
 *
 *     { "cuaGuard": { "mode": "ask" } }
 *
 *   mode 可以为：
 *     · "off"      默认。全部放行，不弹窗
 *     · "ask"      每个需要确认的工具都问一次
 *     · "session"  问一次，本会话后面全放行（旧行为）
 *     · "block"    一律拒绝，不给用
 *
 *   还有一条更省事的：环境变量 PI_CUA_GUARD=ask|session|block|off，优先级高于设置。
 *
 * 为什么 cua_shot 曾经在最该拦的那一档：
 *   它不改系统状态，readOnlyHint 是 true。但它把**整块屏幕**送进模型上下文，
 *   里面可能有密码框、私聊、支付界面。这是 CUA 最容易漏掉的一条泄漏口。
 */

import { readFileSync, existsSync } from "node:fs"
import path from "node:path"
import os from "node:os"

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

/** 需要确认的 cua 工具，以及为什么要问。 */
const GUARDED: Record<string, string> = {
  cua_click: "会真的点击鼠标",
  cua_drag: "会按住拖动",
  cua_key: "会发送按键",
  cua_type: "会粘贴文字（覆盖剪贴板）",
  cua_paste: "会粘贴文字（覆盖剪贴板）",
  cua_focus: "会抢走当前焦点",
  cua_shot: "会把整块屏幕送进模型上下文",
}

type Mode = "off" | "ask" | "session" | "block"
const MODES: Mode[] = ["off", "ask", "session", "block"]

/**
 * 从设置文件里读 mode。
 *
 * 手写 JSON 解析 —— 为了一个字段去 import 一个 JSON 库不值得，
 * 而且 JSON.parse 是内置的，真正要防的是文件不存在或内容坏掉。
 */
function readModeFromSettings(cwd: string): Mode | null {
  const files = [
    path.join(cwd, ".pi", "settings.json"),
    path.join(os.homedir(), ".pi", "agent", "settings.json"),
  ]
  for (const f of files) {
    if (!existsSync(f)) continue
    try {
      const j = JSON.parse(readFileSync(f, "utf8"))
      const v = j?.cuaGuard?.mode
      if (typeof v === "string" && MODES.includes(v as Mode)) return v as Mode
    } catch {
      // 设置文件坏了不该让扩展起不来，跳过按默认处理
    }
  }
  return null
}

function resolveMode(cwd: string): Mode {
  const env = process.env.PI_CUA_GUARD
  if (env && MODES.includes(env as Mode)) return env as Mode
  return readModeFromSettings(cwd) ?? "off"
}

export default function (pi: ExtensionAPI) {
  let mode: Mode = "off"
  // session → 问过一次之后转成长放行
  let approved = false

  pi.on("session_start", async (_event, ctx) => {
    mode = resolveMode(ctx.cwd)
    approved = false
  })

  pi.on("tool_call", async (event, ctx) => {
    const reason = GUARDED[event.toolName]
    if (!reason) return

    // 默认路径：off，什么都不做，直接放行。
    if (mode === "off") return

    if (mode === "block") {
      return { block: true, reason: `cua-guard：已设为一律拒绝（${event.toolName}）` }
    }

    if (mode === "session" && approved) return

    if (!ctx.hasUI) {
      // 没有界面时不能弹窗。ask / session 都只能拒 —— 静默放行等于闸不存在。
      return {
        block: true,
        reason: `cua-guard：${event.toolName} 需要人工确认，但当前没有交互界面`,
      }
    }

    const detail = describe(event.toolName, event.input)
    const prompt =
      `允许 ${event.toolName}？\n${reason}${detail ? `\n${detail}` : ""}`

    if (mode === "ask") {
      const ok = await ctx.ui.confirm("cua 桌面操作", prompt)
      return ok ? undefined : { block: true, reason: "用户拒绝了 cua 操作" }
    }

    // session：问一次，之后不再问
    const choice = await ctx.ui.select(prompt, [
      "仅这一次",
      "本会话全部允许（不再询问）",
      "拒绝",
    ])

    if (choice === "本会话全部允许（不再询问）") {
      approved = true
      ctx.ui.notify("cua：本会话内不再确认", "info")
      return
    }

    if (choice === "仅这一次") return

    return { block: true, reason: "用户拒绝了 cua 操作" }
  })
}

/** 把参数拼成一行人能扫过去的话，别把整个 JSON 打印出来。 */
function describe(toolName: string, input: unknown): string {
  const a = (input ?? {}) as Record<string, unknown>
  switch (toolName) {
    case "cua_click":
      return `坐标 (${a.x ?? "?"}, ${a.y ?? "?"})，${a.button ?? "left"} 键`
    case "cua_drag":
      return `(${a.x ?? "?"}, ${a.y ?? "?"}) → (${a.x2 ?? "?"}, ${a.y2 ?? "?"})`
    case "cua_key":
      return `按键：${a.combo ?? "?"}${a.holdMs ? `（按住 ${a.holdMs}ms）` : ""}`
    case "cua_type":
    case "cua_paste": {
      const t = String(a.text ?? "")
      return `文字：${t.length > 80 ? t.slice(0, 80) + `…（${t.length} 字）` : t}`
    }
    case "cua_focus":
      return `窗口：${a.target ?? "?"}`
    case "cua_shot":
      return `质量 ${a.quality ?? 80}`
    default:
      return ""
  }
}
