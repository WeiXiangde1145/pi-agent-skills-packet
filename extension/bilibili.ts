/**
 * bilibili.ts —— Pi 扩展：把 B 站登录做成 slash 命令。
 *
 *   /bilibili qr      弹窗出二维码，扫码登录，成功自动关闭
 *   /bilibili tr      退出登录（删本地凭证）
 *   /bilibili status  看当前登录的是谁
 *
 * 为什么登录要用 Python 子进程：
 *   B 站登录是扫码换 cookie，不认 OAuth。而 bilibili_api 的 QrCodeLogin 是
 *   有状态的 Python 对象，二维码和轮询必须在同一个进程里，TypeScript 这边
 *   拿不住它。所以拉 login_helper.py，用 stdout 一行一个 JSON 对话。
 *
 * 凭证和 dsh-bili-subagent 是同一份（~/.dsh/bili-duty/bili_credential.json），
 * 登一次两边都能用。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { truncateToWidth } from "@earendil-works/pi-tui"

// ── 路径 ─────────────────────────────────────────────────────────────────────

const HOME = homedir()
const BILI_DIR = path.join(HOME, ".dsh", "bili-duty")
const CRED_FILE = path.join(BILI_DIR, "bili_credential.json")
const QR_FILE = path.join(BILI_DIR, "qrcode_login.png")

/** 扩展自己的目录（ESM 下没有 __dirname）。 */
function selfDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    return process.cwd()
  }
}

/**
 * 找 login_helper.py。装的方式不同，位置就不同，所以按候选顺序找：
 * 扩展同目录 → 同目录下的 extension/ 子目录 → 环境变量指定。
 */
function findHelper(): string | null {
  const here = selfDir()
  const candidates = [
    process.env.PI_BILI_HELPER,
    path.join(here, "login_helper.py"),
    path.join(here, "extension", "login_helper.py"),
    path.join(here, "..", "extension", "login_helper.py"),
    path.join(BILI_DIR, "login_helper.py"),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return null
}

/** 找带 bilibili_api 的那个解释器。系统 python 跑不起来（没装库）。 */
function findPython(): string | null {
  const isWin = process.platform === "win32"
  const candidates = [
    process.env.PI_BILI_PYTHON,
    path.join(BILI_DIR, ".venv", isWin ? "Scripts" : "bin", isWin ? "python.exe" : "python"),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return null
}

// ── 凭证 ─────────────────────────────────────────────────────────────────────

type Credential = { sessdata?: string; bili_jct?: string; buvid3?: string; dedeuserid?: string }

function readCredential(): Credential | null {
  if (!existsSync(CRED_FILE)) return null
  try {
    const data = JSON.parse(readFileSync(CRED_FILE, "utf8"))
    if (data && typeof data === "object" && data.sessdata) return data as Credential
  } catch {
    // 文件写坏了就当没登录，重扫一次即可恢复
  }
  return null
}

// ── 弹窗组件 ─────────────────────────────────────────────────────────────────

type Phase = "starting" | "waiting" | "scanned" | "done" | "timeout" | "error" | "cancelled"

type Outcome =
  | { ok: true; username: string; uid: string }
  | { ok: false; reason: Phase; message?: string }

const PHASE_TEXT: Record<Phase, string> = {
  starting: "正在生成二维码…",
  waiting: "请用 B站 App 扫码（180 秒内有效）",
  scanned: "已扫码，请在手机上点「确认登录」",
  done: "登录成功",
  timeout: "二维码已过期，请重新执行 /bilibili qr",
  error: "出错了",
  cancelled: "已取消",
}

/**
 * 弹一个浮层显示二维码，后台读 helper 的 JSON 事件刷新。
 * 收到 done / timeout / error 就自己关掉。
 */
async function showQrOverlay(
  ctx: ExtensionCommandContext,
  python: string,
  helper: string
): Promise<Outcome> {
  let child: ChildProcess | null = null

  const outcome = await ctx.ui.custom<Outcome>(
    (tui, theme, keybindings, finish) => {
      const state = {
        phase: "starting" as Phase,
        qr: [] as string[],
        detail: "",
        username: "",
        uid: "",
      }
      let settled = false

      const settle = (o: Outcome) => {
        if (settled) return
        settled = true
        try {
          child?.kill()
        } catch {
          /* 已经退了就算了 */
        }
        finish(o)
      }

      const redraw = () => {
        if (!settled) tui.requestRender()
      }

      // ── 起子进程 ──
      try {
        child = spawn(python, [helper], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
        })
      } catch (e) {
        state.phase = "error"
        state.detail = `启动 Python 失败：${(e as Error)?.message ?? e}`
        redraw()
        return makeComponent()
      }

      let buf = ""
      child.stdout?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => {
        buf += chunk
        let idx: number
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line) continue
          let ev: any
          try {
            ev = JSON.parse(line)
          } catch {
            continue
          }
          handleEvent(ev)
        }
      })

      let stderrTail = ""
      child.stderr?.setEncoding("utf8")
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-500)
      })

      child.on("error", (e) => {
        state.phase = "error"
        state.detail = `Python 进程出错：${e.message}`
        redraw()
      })

      // 用 close 不用 exit：exit 可能先于 stdout 的最后一批 data 触发。
      // helper 在「已有凭证」时会吐一条 already_logged_in 就秒退，
      // 用 exit 会读漏那条记录。
      child.on("close", (code) => {
        if (settled) return
        // 正常结束的话事件已经把 settle 掉了；走到这里说明没打招呼就退了
        if (state.phase === "starting" || state.phase === "waiting" || state.phase === "scanned") {
          state.phase = code === 2 ? "timeout" : "error"
          if (state.phase === "error") {
            state.detail = stderrTail.trim().slice(-300) || `helper 退出（code=${code}）`
          }
          redraw()
          settle({ ok: false, reason: state.phase, message: state.detail })
        }
      })

      function handleEvent(ev: any): void {
        switch (ev.event) {
          case "qr": {
            const compact: string = ev.compact || ev.plain || ""
            state.qr = compact.split("\n").filter((l: string) => l.trim().length > 0)
            state.phase = "waiting"
            state.detail = ev.file || ""
            redraw()
            break
          }
          case "scanned":
            state.phase = "scanned"
            redraw()
            break
          case "already_logged_in":
            state.phase = "done"
            state.uid = String(ev.uid ?? "")
            redraw()
            settle({ ok: true, username: "", uid: state.uid })
            break
          case "done":
            state.phase = "done"
            state.username = ev.username || ""
            state.uid = String(ev.uid ?? "")
            redraw()
            settle({ ok: true, username: state.username, uid: state.uid })
            break
          case "timeout":
            state.phase = "timeout"
            redraw()
            settle({ ok: false, reason: "timeout" })
            break
          case "error":
            state.phase = "error"
            state.detail = ev.message || "未知错误"
            redraw()
            settle({ ok: false, reason: "error", message: state.detail })
            break
          default:
            break
        }
      }

      function makeComponent() {
        return {
          render(width: number): string[] {
            const lines: string[] = []
            const rule = theme.fg("accent", "─".repeat(Math.max(10, Math.min(width, 56))))

            lines.push(theme.fg("accent", "  B 站扫码登录"))
            lines.push(rule)

            const statusColor =
              state.phase === "done" ? "success"
              : state.phase === "error" || state.phase === "timeout" ? "error"
              : state.phase === "scanned" ? "warning"
              : "accent"
            lines.push(theme.fg(statusColor, `  ${PHASE_TEXT[state.phase]}`))
            lines.push("")

            if (state.phase === "done") {
              const who = state.username ? `${state.username}（uid ${state.uid}）` : `uid ${state.uid}`
              lines.push(theme.fg("success", `  ${who}`))
              lines.push(theme.fg("dim", "  凭证已写入，Pi 和 DSH 都能直接用"))
            } else if (state.phase === "error") {
              for (const l of String(state.detail || "").split("\n").slice(-6)) {
                lines.push(theme.fg("dim", `  ${l}`))
              }
            } else if (state.qr.length > 0) {
              // 二维码本身不长，但要给它留白边，否则扫不出来
              for (const l of state.qr) lines.push(`  ${l}`)
              lines.push("")
              if (state.detail) {
                lines.push(theme.fg("dim", `  扫不出来就打开：${state.detail}`))
              }
            } else if (state.phase === "starting") {
              lines.push(theme.fg("dim", "  ···"))
            }

            lines.push("")
            lines.push(rule)
            const hint =
              state.phase === "done" || state.phase === "error" || state.phase === "timeout"
                ? "  按任意键关闭"
                : "  Esc 取消    扫码后在手机上确认即可，窗口会自己关"
            lines.push(theme.fg("dim", hint))

            return lines.map((l) => truncateToWidth(l, width))
          },

          handleInput(data: string): void {
            const finished =
              state.phase === "done" || state.phase === "error" || state.phase === "timeout"
            if (finished) {
              settle(
                state.phase === "done"
                  ? { ok: true, username: state.username, uid: state.uid }
                  : { ok: false, reason: state.phase, message: state.detail }
              )
              return
            }
            if (keybindings.matches(data, "tui.select.cancel")) {
              state.phase = "cancelled"
              settle({ ok: false, reason: "cancelled" })
            }
          },

          invalidate(): void {
            /* 无缓存，不需要做事 */
          },
        }
      }

      return makeComponent()
    },
    {
      overlay: true,
      overlayOptions: { anchor: "center", width: 62, margin: 1 },
      blocked: { kind: "auth", message: "等待 B站 扫码登录" },
    }
  )

  try {
    child?.kill()
  } catch {
    /* ignore */
  }
  return outcome
}

// ── 命令 ─────────────────────────────────────────────────────────────────────

const SUBS = ["qr", "tr", "status"] as const

export default function (pi: ExtensionAPI) {
  pi.registerCommand("bilibili", {
    description: "B 站登录：qr 扫码登录 / tr 退出登录 / status 看当前账号",
    getArgumentCompletions: (prefix: string) => {
      const p = prefix.trim().toLowerCase()
      const items = SUBS.map((s) => ({
        value: s,
        label: s,
        description:
          s === "qr" ? "扫码登录（弹窗出二维码）"
          : s === "tr" ? "退出登录，删掉本地凭证"
          : "看当前登录的是谁",
      })).filter((i) => i.value.startsWith(p))
      return items.length > 0 ? items : null
    },

    handler: async (args, ctx) => {
      const sub = (args || "").trim().toLowerCase().split(/\s+/)[0] || "qr"

      // ── status ──
      if (sub === "status") {
        const cred = readCredential()
        if (!cred) {
          ctx.ui.notify("还没登录 B 站。执行 /bilibili qr 扫码登录。", "info")
          return
        }
        ctx.ui.notify(`已登录（uid ${cred.dedeuserid || "?"}）\n凭证：${CRED_FILE}`, "info")
        return
      }

      // ── tr：退出登录 ──
      if (sub === "tr" || sub === "logout") {
        const cred = readCredential()
        if (!cred) {
          ctx.ui.notify("本来就没登录。", "info")
          return
        }
        const yes = await ctx.ui.confirm(
          "退出 B 站登录？",
          `会删掉 ${CRED_FILE}。\nDSH 那边的 B 站插件也会一起失效。`
        )
        if (!yes) {
          ctx.ui.notify("已取消。", "info")
          return
        }
        try {
          unlinkSync(CRED_FILE)
          ctx.ui.notify("已退出登录，凭证已删除。", "info")
        } catch (e) {
          ctx.ui.notify(`删除凭证失败：${(e as Error)?.message ?? e}`, "error")
        }
        return
      }

      // ── qr：扫码登录 ──
      if (sub !== "qr" && sub !== "login") {
        ctx.ui.notify(`未知子命令：${sub}\n可用：qr / tr / status`, "warning")
        return
      }

      // 已经登录就别让人白扫
      const existing = readCredential()
      if (existing) {
        ctx.ui.notify(
          `已经登录了（uid ${existing.dedeuserid || "?"}），不用重复扫码。\n` +
            `要换号先执行 /bilibili tr 退出。`,
          "info"
        )
        return
      }

      const python = findPython()
      if (!python) {
        ctx.ui.notify(
          `找不到带 bilibili_api 的 Python。\n` +
            `期望位置：${path.join(BILI_DIR, ".venv")}\n` +
            `或用环境变量 PI_BILI_PYTHON 指定解释器。`,
          "error"
        )
        return
      }

      const helper = findHelper()
      if (!helper) {
        ctx.ui.notify(
          `找不到 login_helper.py。\n` +
            `它应该和本扩展放在一起，或用环境变量 PI_BILI_HELPER 指定。`,
          "error"
        )
        return
      }

      if (!ctx.hasUI) {
        ctx.ui.notify("登录需要交互界面，当前模式下用不了。", "error")
        return
      }

      const outcome = await showQrOverlay(ctx, python, helper)

      if (outcome.ok) {
        const who = outcome.username ? `${outcome.username}（uid ${outcome.uid}）` : `uid ${outcome.uid || "?"}`
        ctx.ui.notify(`B 站登录成功：${who}`, "info")
      } else if (outcome.reason === "timeout") {
        ctx.ui.notify("二维码过期了，重新执行 /bilibili qr。", "warning")
      } else if (outcome.reason === "error") {
        ctx.ui.notify(`登录失败：${outcome.message || "未知错误"}`, "error")
      }
      // cancelled 就不吵了
    },
  })
}
