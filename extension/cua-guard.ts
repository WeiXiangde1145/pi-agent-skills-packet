/**
 * cua-guard.ts —— Pi 扩展：给 cua 的桌面操作加一道会话级的确认闸。
 *
 * 为什么需要它：
 *   cua 把鼠标和键盘交给模型。坐标是模型给的，它照做，**不判断该不该点**。
 *   MCP 层拦不住这件事 —— MCP 只负责「把工具给模型」，没有权限概念。
 *   Pi 的 tool_call 事件能拦，所以拦截放在这里。
 *
 * 为什么是「会话级」而不是「每次调用都问」：
 *   每点一下鼠标弹一次窗，三分钟就能把人的耐心磨光，
 *   而人一旦习惯性点「允许」，这道闸就形同虚设。
 *   所以第一次真正需要确认时问一次，并让用户选范围：
 *     · 仅这一次
 *     · 本会话全部允许
 *     · 改主意了，全程都问
 *   换会话（新开 / 恢复 / fork / reload）重新问。
 *
 * 为什么 cua_shot 也要拦：
 *   它不改系统状态，readOnlyHint 是 true。但它把**整块屏幕**送进模型上下文，
 *   里面可能有密码框、私聊、支付界面。这是 CUA 最容易漏掉的一条泄漏口。
 *
 * 纯只读、不出去的东西放行：cua_windows（枚举窗口标题，本地）、
 * cua_zoom（只看一小块，用户主动点名了区域）。
 */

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

type Decision = "ask" | "allow-all"

export default function (pi: ExtensionAPI) {
  // 会话级状态。换会话时在 session_start 里重置。
  let decision: Decision = "ask"

  pi.on("session_start", async () => {
    decision = "ask"
  })

  pi.on("tool_call", async (event, ctx) => {
    const reason = GUARDED[event.toolName]
    if (!reason) return

    if (decision === "allow-all") return

    // 没有 UI 的场合（比如非交互式跑）不能弹窗，只能拒。
    // 静默放行是错的：这道闸存在的意义就是「没人看着的时候别动手」。
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `cua-guard：${event.toolName} 需要人工确认，但当前没有交互界面`,
      }
    }

    const detail = describe(event.toolName, event.input)
    const choice = await ctx.ui.select(
      `允许 ${event.toolName}？\n${reason}${detail ? `\n${detail}` : ""}`,
      [
        "仅这一次",
        "本会话全部允许（不再询问）",
        "拒绝",
        "一直询问（恢复默认）",
      ]
    )

    if (choice === "本会话全部允许（不再询问）") {
      decision = "allow-all"
      ctx.ui.notify("cua：本会话内不再确认", "info")
      return
    }

    if (choice === "一直询问（恢复默认）") {
      decision = "ask"
      return { block: true, reason: "用户选择一直询问，本次已拒绝" }
    }

    if (choice === "仅这一次") return

    // 选「拒绝」或直接 ESC —— ESC 返回 undefined，也当拒绝处理。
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
