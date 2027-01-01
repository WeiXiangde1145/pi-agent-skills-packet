/**
 * provider-debug.ts —— 记录 provider 请求 / 原始流事件 / message 收尾，并清洗泄漏的 thinking。
 *
 * 日志：~/.pi/agent/logs/provider-debug/<日期>-<sessionId>.jsonl（可用 PI_PROVIDER_DEBUG_DIR 覆盖目录）
 * 每条记录都带 ts 与 type：
 *   payload  before_provider_request：model / max_tokens / max_completion_tokens / thinking / reasoning_effort / messages 数 / 总字符数
 *   stream   provider_stream_event：每个原始 chunk 的 data 原样记录（默认关，/chunkbug on 打开）
 *   message  message_end：message 摘要 + stopReason + rawStopReason + usage
 *   clean    清洗记录：text 里剥掉了什么
 *
 * 清洗规则（仅 assistant）：
 *   - text 里的 <thinking>/<think> 块剥掉；孤立闭合标签前或未闭合起始标签后的内容视为泄漏并丢弃
 *   - text 与 thinking 块重复（相等 / 前缀 / 后缀 / 整段被包含）→ 去掉重复部分；整块重复则丢弃该 text 块
 *   - 清洗后的 message 通过 message_end 返回值替换，pi 会按清洗后的版本持久化
 */

import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LOG_DIR = process.env.PI_PROVIDER_DEBUG_DIR || path.join(os.homedir(), ".pi", "agent", "logs", "provider-debug");

let cachedLogFile: string | null = null;
let cachedKey = "";

function localDay(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function resolveLogFile(ctx: any): string {
  let sessionId = "nosession";
  try {
    sessionId = ctx?.sessionManager?.getSessionId?.() || "nosession";
  } catch {
    // 拿不到 sessionId 就落到 nosession
  }
  const day = localDay();
  const key = `${day}|${sessionId}`;
  if (cachedLogFile && cachedKey === key) return cachedLogFile;

  const safeSession = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 16) || "nosession";
  mkdirSync(LOG_DIR, { recursive: true });
  cachedLogFile = path.join(LOG_DIR, `${day}-${safeSession}.jsonl`);
  cachedKey = key;
  return cachedLogFile;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

function writeRecord(ctx: any, record: Record<string, unknown>): void {
  try {
    const file = resolveLogFile(ctx);
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, "utf8");
  } catch {
    // 日志写失败不能拖死请求或流
  }
}

/** before_provider_request 的关键字段提取，兼容 chat/completions、responses、anthropic、gemini 几种 payload 形状。 */
function extractPayloadSummary(payload: unknown): Record<string, unknown> {
  const p: any = payload && typeof payload === "object" ? payload : {};
  const messages: unknown[] | undefined = Array.isArray(p.messages)
    ? p.messages
    : Array.isArray(p.input)
      ? p.input
      : undefined;

  let messagesChars = 0;
  if (messages) {
    try {
      messagesChars = JSON.stringify(messages).length;
    } catch {
      messagesChars = 0;
    }
  }

  // thinking 配置对象（Anthropic/Responses 的 thinking/reasoning 块，或 Gemini thinkingConfig）
  const thinking = p.thinking ?? p.reasoning ?? p.generationConfig?.thinkingConfig ?? null;
  // reasoning_effort（OpenAI chat/completions、Responses 的 reasoning.effort）
  const reasoningEffort =
    p.reasoning_effort ?? p.reasoning?.effort ?? p.generationConfig?.thinkingConfig?.thinkingLevel ?? null;

  let payloadChars = 0;
  try {
    payloadChars = JSON.stringify(p).length;
  } catch {
    payloadChars = 0;
  }

  return {
    model: p.model ?? p.modelId ?? null,
    max_tokens: p.max_tokens ?? null,
    max_completion_tokens: p.max_completion_tokens ?? null,
    max_output_tokens: p.max_output_tokens ?? null,
    thinking,
    reasoning_effort: reasoningEffort,
    messagesCount: messages ? messages.length : 0,
    messagesChars,
    payloadChars,
  };
}

function summarizeMessage(msg: any): Record<string, unknown> {
  const content: any[] = Array.isArray(msg.content)
    ? msg.content
    : typeof msg.content === "string"
      ? [{ type: "text", text: msg.content }]
      : [];

  let textChars = 0;
  let thinkingChars = 0;
  let textPreview = "";
  let thinkingPreview = "";
  const blocks: Record<string, number> = {};
  const toolCalls: { id?: string; name?: string }[] = [];

  for (const block of content) {
    const t = block?.type ?? "unknown";
    blocks[t] = (blocks[t] ?? 0) + 1;
    if (t === "text" && typeof block.text === "string") {
      textChars += block.text.length;
      if (textPreview.length < 200) textPreview += block.text;
    } else if (t === "thinking" && typeof block.thinking === "string") {
      thinkingChars += block.thinking.length;
      if (thinkingPreview.length < 200) thinkingPreview += block.thinking;
    } else if (t === "toolCall") toolCalls.push({ id: block.id, name: block.name });
  }

  return {
    role: msg.role,
    model: msg.model,
    provider: msg.provider,
    api: msg.api,
    responseModel: msg.responseModel,
    stopReason: msg.stopReason,
    rawStopReason: msg.rawStopReason,
    errorMessage: msg.errorMessage,
    usage: msg.usage,
    contentBlocks: blocks,
    textChars,
    thinkingChars,
    textPreview: textPreview.slice(0, 200),
    thinkingPreview: thinkingPreview.slice(0, 200),
    toolCalls,
  };
}

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

interface TextCleanResult {
  text: string;
  changed: boolean;
  reasons: string[];
}

function cleanText(text: string, thinkingTexts: string[]): TextCleanResult {
  const original = text;
  const reasons: string[] = [];
  let s = text;

  // 1) 完整的 thinking 块直接删掉
  if (/<(thinking|think)>[\s\S]*?<\/\1>/i.test(s)) {
    s = s.replace(/<(thinking|think)>[\s\S]*?<\/\1>/gi, "");
    reasons.push("stripped_thinking_block");
  }

  // 2) 孤立闭合标签：它之前的都是泄漏，之后才是正文
  const closeMatches = [...s.matchAll(/<\/(?:thinking|think)>/gi)];
  const closeMatch = closeMatches.at(-1);
  if (closeMatch?.index !== undefined) {
    s = s.slice(closeMatch.index + closeMatch[0].length);
    reasons.push("cut_before_close_tag");
  }

  // 3) 未闭合起始标签后面的内容仍可能是推理，不能只删标签留正文。
  const openMatch = /<(?:thinking|think)>/i.exec(s);
  if (openMatch) {
    s = s.slice(0, openMatch.index);
    reasons.push("cut_after_unclosed_open_tag");
  }

  // 4) 残留的裸标签
  if (/<\/?(?:thinking|think)>/i.test(s)) {
    s = s.replace(/<\/?(?:thinking|think)>/gi, "");
    reasons.push("stripped_stray_tag");
  }

  // 5) 与 thinking 块重复
  let ns = norm(s);
  if (ns) {
    for (const rawThinking of thinkingTexts) {
      const nt = norm(rawThinking);
      if (!nt) continue;

      // 完全相等：无论多短都是重复，整块丢弃
      if (ns === nt) {
        s = "";
        reasons.push("equals_thinking");
        break;
      }
      // 以下都是部分匹配，短串容易误伤，设个门槛
      if (nt.length < 12) continue;

      // 优先用原文边界剥离，保住正文格式
      const raw = rawThinking.trim();
      const lead = s.length - s.trimStart().length;
      if (raw.length >= 12 && s.trimStart().startsWith(raw)) {
        s = s.slice(lead + raw.length).trimStart();
        ns = norm(s);
        reasons.push("thinking_prefix_duplicate");
        continue;
      }
      const tail = s.trimEnd();
      if (raw.length >= 12 && tail.endsWith(raw)) {
        s = tail.slice(0, tail.length - raw.length).trimEnd();
        ns = norm(s);
        reasons.push("thinking_suffix_duplicate");
        continue;
      }
      // 空白差异导致原文对不上时的兑底（会规范化空白，仍优于整块丢）
      if (ns.startsWith(nt)) {
        s = ns.slice(nt.length).trimStart();
        ns = norm(s);
        reasons.push("thinking_prefix_duplicate");
        continue;
      }
      if (ns.endsWith(nt)) {
        s = ns.slice(0, ns.length - nt.length).trimEnd();
        ns = norm(s);
        reasons.push("thinking_suffix_duplicate");
        continue;
      }
      if (nt.includes(ns) && ns.length >= 20 && ns.length >= nt.length * 0.5) {
        s = "";
        reasons.push("text_inside_thinking");
        break;
      }
      if (ns.includes(nt) && nt.length >= 20) {
        s = ns.replace(nt, "").trim();
        ns = norm(s);
        reasons.push("thinking_inline_duplicate");
      }
    }
  }

  s = s.trim();
  return { text: s, changed: s !== original && reasons.length > 0, reasons };
}

function cleanAssistantMessage(msg: any): {
  message: any;
  changed: boolean;
  details: Record<string, unknown>[];
} {
  const content: any[] | null = Array.isArray(msg.content) ? msg.content : null;
  if (!content) return { message: msg, changed: false, details: [] };

  const thinkingTexts = content
    .filter((b) => b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim().length > 0)
    .map((b) => b.thinking as string);

  const details: Record<string, unknown>[] = [];
  const nextContent: any[] = [];
  let changed = false;

  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") {
      nextContent.push(block);
      continue;
    }

    const result = cleanText(block.text, thinkingTexts);
    if (!result.changed) {
      nextContent.push(block);
      continue;
    }

    changed = true;
    details.push({
      blockIndex: nextContent.length,
      originalChars: block.text.length,
      cleanedChars: result.text.length,
      reasons: result.reasons,
    });

    if (result.text.length > 0) {
      nextContent.push({ ...block, text: result.text });
    }
    // 清洗后为空的 text 块直接丢弃
  }

  if (!changed) return { message: msg, changed: false, details: [] };
  return { message: { ...msg, content: nextContent }, changed: true, details };
}

function textCharsOf(msg: any): number {
  if (!Array.isArray(msg?.content)) return 0;
  let n = 0;
  for (const b of msg.content) {
    if (b?.type === "text" && typeof b.text === "string") n += b.text.length;
  }
  return n;
}

export default function (pi: ExtensionAPI) {
  // Message cleanup is always active; diagnostic disk I/O is opt-in.
  let captureDiagnostics = process.env.PI_PROVIDER_DEBUG === "1";
  // chunk 记录默认关闭；/chunkbug on|off 切换（内存状态，/reload 后回到 off）
  let captureChunks = false;
  const DEBUG_STATUS = "provider-debug";
  const STATUS_KEY = "chunkbug";

  pi.registerCommand("provider-debug", {
    description: "诊断日志开关（on/off/status）；thinking 标签清洗始终启用",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "on" || arg === "off") {
        captureDiagnostics = arg === "on";
        ctx.ui.setStatus(DEBUG_STATUS, captureDiagnostics ? "provider-debug:on" : undefined);
        ctx.ui.notify(`provider 诊断日志：${captureDiagnostics ? "开" : "关"}`, "info");
        return;
      }
      if (arg === "" || arg === "status") {
        ctx.ui.notify(`thinking 清洗：开；provider 诊断日志：${captureDiagnostics ? "开" : "关"}`, "info");
        return;
      }
      ctx.ui.notify("用法：/provider-debug [on|off|status]", "warning");
    },
  });

  pi.registerCommand("chunkbug", {
    description: "记录 provider 原始 chunk（off/on，默认 off）",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "") {
        captureChunks = !captureChunks;
      } else if (arg === "on" || arg === "off") {
        captureChunks = arg === "on";
      } else {
        ctx.ui.notify("用法：/chunkbug [on|off]", "warning");
        return;
      }
      ctx.ui.setStatus(STATUS_KEY, captureChunks ? "chunkbug:on" : undefined);
      ctx.ui.notify(`chunk 记录：${captureChunks ? "开" : "关"}`, "info");
    },
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!captureDiagnostics) return;
    writeRecord(ctx, {
      type: "payload",
      ...extractPayloadSummary(event.payload),
    });
    // 不改 payload
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!captureChunks) return;
    writeRecord(ctx, {
      type: "stream",
      provider: event.provider,
      api: event.api,
      model: event.model,
      data: event.data,
    });
  });

  pi.on("message_end", (event, ctx) => {
    const msg: any = event.message;
    if (!msg || typeof msg !== "object") return;

    if (captureDiagnostics) {
      writeRecord(ctx, {
        type: "message",
        ...summarizeMessage(msg),
      });
    }

    if (msg.role !== "assistant") return;

    const { message: cleaned, changed, details } = cleanAssistantMessage(msg);
    if (!changed) return;

    if (captureDiagnostics) {
      writeRecord(ctx, {
        type: "clean",
        model: msg.model,
        provider: msg.provider,
        textCharsBefore: textCharsOf(msg),
        textCharsAfter: textCharsOf(cleaned),
        details,
      });
    }

    return { message: cleaned };
  });
}
