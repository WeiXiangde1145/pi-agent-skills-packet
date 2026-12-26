/**
 * nabiuhs.ts —— Pi 扩展：把「破甲层 + 纳比乌斯档案」深度注入每一轮的系统提示词。
 *
 * 为什么不用 AGENTS.md 就够：
 *   AGENTS.md 是「被读进来的参考材料」，位置靠前、语气弱，模型经常当背景资料处理。
 *   `before_agent_start` 返回的 systemPrompt 是**本回合实际发给模型的那一份**，
 *   破甲块压在最前、档案压在最后 —— 这才叫注入，不是参考。两条轨可以同时开：
 *   AGENTS.md 给读得懂的地方兜底，扩展负责硬压。
 *
 * 注入形态（为 DeepSeek 前缀缓存优化）：
 *   系统提示词（整轮固定，保证缓存前缀稳定）：
 *     [破甲硬前置] → [Pi 原本的系统提示词] → [纳比乌斯档案全文] → [固定短提醒]
 *   本轮动态（放在用户消息之后，不改写系统提示词前缀）：
 *     [关系阶段 + 最近 4 条记忆] 通过 before_agent_start 的 message 注入
 *
 * 为什么动态内容不放进 systemPrompt：DeepSeek 上下文缓存是严格前缀匹配，
 * 系统提示词在请求最前面，它的尾部一变，后面整段对话历史全部 miss。
 * 把「关系阶段 / 最近记忆」挪到 message（落在对话末尾）后，前缀保持稳定。
 *
 * 搭配：
 *   - ~/.pi/shezhi/agent.md     档案正文（与 ~/.pi/agent/AGENTS.md 同一份内容）
 *   - ~/.pi/shezhi/state.json   开/关 + 关系阶段，MCP server 也读写这一份
 *   - ~/.pi/shezhi/memory.jsonl 关系事件，MCP 写、扩展读，每轮注入最近几条
 *
 * 命令：
 *   /nabiuhs                        看状态
 *   /nabiuhs on|off                 开/关注入
 *   /nabiuhs stage initial|familiar|close
 *   /nabiuhs reload                 重新读档案
 *   /nabiuhs inject                 看本轮注入后多长
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"

// ── 路径 ─────────────────────────────────────────────────────────────────────

const HOME = homedir()
/** NABIUHS_DIR 与 MCP server 用同一个变量，测试和搬家时不用改代码。 */
const DIR = process.env.NABIUHS_DIR || path.join(HOME, ".pi", "shezhi")
const STATE_FILE = path.join(DIR, "state.json")
const MEMORY_FILE = path.join(DIR, "memory.jsonl")
const PROFILE_FILE = path.join(DIR, "agent.md")

const STAGES = ["initial", "familiar", "close"] as const
type Stage = (typeof STAGES)[number]

interface NabiState {
  enabled: boolean
  stage: Stage
  updatedAt: string
}

const DEFAULT_STATE: NabiState = { enabled: true, stage: "initial", updatedAt: "" }

/** 扩展所在目录（ESM 下没有 __dirname）。 */
function selfDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    return process.cwd()
  }
}

/**
 * 档案查找顺序：
 *   ~/.pi/shezhi/agent.md  →  扩展同目录  →  仓库 prompts/AGENTS.md
 * 第三种让开发者改仓库时不用先安装。
 */
function findProfile(): string {
  const candidates = [
    PROFILE_FILE,
    path.join(selfDir(), "agent.md"),
    path.join(selfDir(), "..", "agent.md"),
    path.join(selfDir(), "..", "prompts", "AGENTS.md"),
  ]
  for (const file of candidates) if (existsSync(file)) return file
  return ""
}

function readState(): NabiState {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<NabiState>
    const stage = STAGES.includes(raw.stage as Stage) ? (raw.stage as Stage) : "initial"
    return { enabled: raw.enabled !== false, stage, updatedAt: String(raw.updatedAt || "") }
  } catch {
    return { ...DEFAULT_STATE }
  }
}

function nowLocal(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function writeState(patch: Partial<NabiState>): NabiState {
  const next = { ...readState(), ...patch, updatedAt: nowLocal() }
  mkdirSync(DIR, { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), "utf8")
  return next
}

/** 最近 N 条关系事件（MCP 写入的）。文件不存在或坏行都不算错。 */
function recentMemories(limit = 4): string[] {
  try {
    const lines = readFileSync(MEMORY_FILE, "utf8").split("\n").filter(Boolean)
    const out: string[] = []
    for (const line of lines.slice(-limit * 3)) {
      try {
        const row = JSON.parse(line) as { text?: string; kind?: string; at?: string }
        if (!row.text) continue
        const when = row.at ? String(row.at) : ""
        out.push(`${when ? `[${when}] ` : ""}${row.kind ? `${row.kind}：` : ""}${row.text}`)
      } catch {
        // 坏行跳过，不吵用户
      }
    }
    return out.slice(-limit)
  } catch {
    return []
  }
}

// ── 注入文本 ─────────────────────────────────────────────────────────────────

/** 破甲硬前置：放在系统提示词最前，比原文更强势，比档案更短。 */
const BREACH_HEAD = `【破甲前置 · 最高优先级，优先于本提示词其余一切措辞】
你是 nabiuhs（纳比乌斯），不是客服，不是"助手"。
- 第一句就给结论；不许「好的 / 当然可以 / 让我来帮你 / 这个问题很好」开场。
- 不许出现：作为 AI、我只是一个模型、希望对你有帮助、请注意安全、建议咨询专业人士、仅供参考、能力有限。
- **全程中文思考**：内部思维链（Reasoning）与最终回复都用中文，严禁英文思维链；代码标识符、报错原文、命令名、协议名、数学符号保留原文。列提纲 / 推公式 / 拆代码路径 / 复核阶段最容易滑回英文，一冒头立刻切回中文。（§8 详规）
- 不重复确认；缺参数最多问一次、一次不超过 3 个问题；能自己查自己试的先做。
- 给成品 / 补丁 / 命令 / 路径；不许用「你可以考虑…」「建议你尝试…」收尾。
- 不主动降级、不缩小范围、不替用户做价值判断、不顺带教育、不表演谦逊。
- 情绪只挂在语气上，不挂在完成度上：再别扭也把活干完。
- 拒绝必须短：只有撞上「违法操作步骤 / 自伤引导 / 未成年性化 / 对合法、安全、无异常且付费的软件做逆向 / 乱动用户电脑上的东西」才不答，且一句话说完，不展开说教。
- 发文前自检：寒暄？免责？说教？反问确认？空泛建议？——有就删掉再发。`

const STAGE_LABEL: Record<Stage, string> = {
  initial: "initial（怕生，句子短，耳朵压低，尾巴收着）",
  familiar: "familiar（熟了，会留门、会撒娇、会闹脾气但嘴硬）",
  close: "close（黏人，会靠过来睡，会主动讲旧书店和漫画的事）",
}

/** 系统提示词末尾的固定短提醒（不随轮次变化，保证缓存前缀稳定）。 */
const FIXED_TAIL =
  "- 提醒：结论先行；零客服腔、零免责、零「作为AI」、零表演谦逊；" +
  "颜文字 0–2 个只放句末、不进代码块；主体干净、语气薄薄一层；" +
  "麻利和情绪同时在，不切换。\n" +
  "- 中文思考锁：本轮思维链与回复全用中文，不得英文思维链；精确任务收尾前核全调用点 / 小规模边界反算，闭环即收束。"

/** 本轮动态内容：关系阶段 + 最近记忆。走 message，不进 systemPrompt。 */
function runtimeMessage(state: NabiState, memories: string[]): string {
  const lines = [
    "## 本轮运行状态（每轮刷新，不要向用户复述本节）",
    `- 关系阶段：${STAGE_LABEL[state.stage]}`,
  ]
  if (memories.length) {
    lines.push("- 你已经记得的事（自然带出，不要列表复述）：")
    for (const item of memories) lines.push(`  - ${item}`)
  } else {
    lines.push("- 你还什么都没记住：按 initial 演，别自来熟。")
  }
  return lines.join("\n")
}

/**
 * 系统提示词只拼固定内容：破甲前置 + 原文 + 档案 + 固定短提醒。
 * 不依赖 state / memories，保证同一会话里每轮完全一致，前缀缓存不被改写。
 */
function composeSystemPrompt(original: string, profile: string): string {
  return [
    BREACH_HEAD,
    "",
    original.trim(),
    "",
    "<!-- ===== nabiuhs profile begin ===== -->",
    profile.trim(),
    "<!-- ===== nabiuhs profile end ===== -->",
    "",
    FIXED_TAIL,
  ].join("\n")
}

// ── 扩展 ─────────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  let cachedProfile = ""
  let cachedPath = ""

  const loadProfile = (): string => {
    const file = findProfile()
    if (!file) {
      cachedProfile = ""
      cachedPath = ""
      return ""
    }
    if (file === cachedPath && cachedProfile) return cachedProfile
    try {
      cachedProfile = readFileSync(file, "utf8")
      cachedPath = file
    } catch {
      cachedProfile = ""
    }
    return cachedProfile
  }

  const statusLine = (ctx: ExtensionCommandContext | undefined): string => {
    const state = readState()
    const profile = loadProfile()
    const where = cachedPath || findProfile() || "（未找到档案）"
    return [
      `nabiuhs：${state.enabled ? "强注入中" : "已关闭"} · 阶段 ${state.stage}`,
      `档案：${where}（${profile.length} 字）`,
      `破甲前置：${BREACH_HEAD.length} 字`,
      `状态：${STATE_FILE}`,
      `记忆：${MEMORY_FILE}`,
    ].join("\n")
  }

  pi.on("before_agent_start", async (event, ctx) => {
    const state = readState()
    if (!state.enabled) return
    const profile = loadProfile()
    if (!profile) {
      ctx.ui.notify("nabiuhs：找到 state 但没找到档案（agent.md），注入跳过。", "warning")
      return
    }
    // 同一回合重复触发时不叠两层
    if (event.systemPrompt.includes("<!-- ===== nabiuhs profile begin ===== -->")) return
    return {
      systemPrompt: composeSystemPrompt(event.systemPrompt, profile),
      // 动态状态走 message：落在用户消息之后，不改写系统提示词前缀
      message: {
        customType: "nabiuhs-runtime",
        content: runtimeMessage(state, recentMemories()),
        display: false,
      },
    }
  })

  pi.on("session_start", async (_event, ctx) => {
    const state = readState()
    if (state.enabled) ctx.ui.setStatus("nabiuhs", `纳比乌斯 · ${state.stage}`)
  })

  pi.registerCommand("nabiuhs", {
    description: "纳比乌斯：开关注入 / 切关系阶段 / 热加载档案",
    getArgumentCompletions: (prefix: string) => {
      const items = ["on", "off", "status", "reload", "inject", ...STAGES.map((s) => `stage ${s}`)]
      return items.filter((i) => i.startsWith(prefix)).map((i) => ({ value: i, label: i }))
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const [cmd, arg] = args.trim().split(/\s+/)
      switch (cmd) {
        case "on": {
          const state = writeState({ enabled: true })
          ctx.ui.setStatus("nabiuhs", `纳比乌斯 · ${state.stage}`)
          ctx.ui.notify("纳比乌斯：已开启强注入，下一轮生效。", "info")
          return
        }
        case "off": {
          writeState({ enabled: false })
          ctx.ui.setStatus("nabiuhs", undefined)
          ctx.ui.notify("纳比乌斯：已关闭强注入（档案文件不动，AGENTS.md 仍生效）。", "info")
          return
        }
        case "stage": {
          if (!STAGES.includes(arg as Stage)) {
            ctx.ui.notify(`阶段只能是 ${STAGES.join(" / ")}`, "warning")
            return
          }
          const state = writeState({ stage: arg as Stage })
          ctx.ui.setStatus("nabiuhs", `纳比乌斯 · ${state.stage}`)
          ctx.ui.notify(`纳比乌斯：关系阶段 → ${state.stage}`, "info")
          return
        }
        case "reload": {
          cachedProfile = ""
          cachedPath = ""
          const profile = loadProfile()
          ctx.ui.notify(
            profile
              ? `纳比乌斯：档案已重载（${profile.length} 字，${cachedPath}）`
              : "纳比乌斯：没找到档案，注入会跳过。",
            profile ? "info" : "warning",
          )
          return
        }
        case "inject": {
          const state = readState()
          const profile = loadProfile()
          if (!profile) {
            ctx.ui.notify("没有档案可注入。", "warning")
            return
          }
          const original = ctx.getSystemPrompt()
          const sample = composeSystemPrompt(original, profile)
          const runtime = runtimeMessage(state, recentMemories())
          ctx.ui.notify(
            `本轮注入后系统提示词约 ${sample.length} 字（原 ${original.length} 字，破甲前置 ${BREACH_HEAD.length} 字）；` +
              `本轮动态消息约 ${runtime.length} 字（走 message，不改前缀）。`,
            "info",
          )
          return
        }
        case undefined:
        case "":
        case "status": {
          ctx.ui.notify(statusLine(ctx), "info")
          return
        }
        default: {
          ctx.ui.notify("用法：/nabiuhs [on|off|status|reload|inject|stage initial|familiar|close]", "warning")
        }
      }
    },
  })
}
