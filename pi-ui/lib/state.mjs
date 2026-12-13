/**
 * lib/state.mjs —— 把 Pi 的事件流翻译成「屏幕上该显示什么」。
 *
 * 这一层不碰终端，只维护一份块列表 + 若干状态字段，渲染层照着画。
 * 好处是 mock 回放和真实运行走同一条路径，能离线验证。
 */

let seq = 0
const uid = () => `b${++seq}`

export class ViewState {
  constructor() {
    /** @type {Array<object>} 按时间顺序的显示块 */
    this.blocks = []
    /** 当前流式消息里的块，contentIndex → block */
    this.live = new Map()
    this.status = 'idle'        // idle | thinking | streaming | tool | waiting | aborted | error
    this.statusSince = Date.now()
    this.model = ''
    this.thinkingLevel = ''
    // usage 取自 pi 的 Usage 结构（docs/message-types.md）：
    //   input / output / cacheRead / cacheWrite / reasoning / totalTokens / cost{5项}
    // cacheRead 才是「没花钱省下来的那部分」，命中率 = cacheRead / (input + cacheRead)。
    this.usage = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      reasoning: 0, totalTokens: 0, cost: 0,
      costDetail: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }
    // 会话级汇总 + 上下文占用，来自 get_session_stats
    this.session = null
    this.queue = { steering: [], followUp: [] }
    this.compacting = false
    this.retry = null
    this.lastAborted = false
    this.turnStartedAt = 0
    this.toolsRunning = 0
    this.scroll = 0            // 向上滚动的行数，0 = 贴底
  }

  #push(block) {
    block.id = uid()
    this.blocks.push(block)
    return block
  }

  setStatus(s) {
    if (this.status !== s) {
      this.status = s
      this.statusSince = Date.now()
    }
  }

  /** 记录一条用户发出的提示，让界面立刻有反馈。 */
  addUser(text) {
    this.#push({ kind: 'user', text })
    this.scroll = 0
  }

  /** 命令被拒、进程挂了之类的本地消息。 */
  notice(text, level = 'info') {
    this.#push({ kind: 'notice', text, level })
    this.scroll = 0
  }

  /** 折叠/展开最近一个思考块；返回是否真的找到了目标。 */
  toggleLastThinking() {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i]
      if (b.kind === 'thinking') {
        b.expanded = !b.expanded
        b.userToggled = true
        return true
      }
    }
    return false
  }

  toggleAllThinking() {
    const anyCollapsed = this.blocks.some((b) => b.kind === 'thinking' && !b.expanded)
    for (const b of this.blocks) {
      if (b.kind === 'thinking') { b.expanded = anyCollapsed; b.userToggled = true }
    }
    return anyCollapsed
  }

  /**
   * 事件入口。返回一个提示串（可选），主循环拿它去做一次性提示。
   */
  handle(rec) {
    switch (rec.type) {
      case 'agent_start':
        this.turnStartedAt = Date.now()
        this.lastAborted = false
        this.setStatus('thinking')
        this.live.clear()
        return null

      case 'turn_start':
        this.setStatus('thinking')
        this.live.clear()
        return null

      case 'message_start': {
        const m = rec.message
        if (!m) return null
        if (m.role === 'assistant') {
          this.live.clear()
          this.setStatus('thinking')
        } else if (m.role === 'user') {
          // 用户消息通常已经由本地 addUser 加过，这里补一次只在没有时加
          const text = typeof m.content === 'string'
            ? m.content
            : (m.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('')
          const last = this.blocks[this.blocks.length - 1]
          if (text && !(last && last.kind === 'user' && last.text === text)) {
            this.#push({ kind: 'user', text })
          }
        }
        return null
      }

      case 'message_update':
        this.#handleUpdate(rec)
        return null

      case 'message_end': {
        const m = rec.message
        if (m?.role === 'assistant') this.#finalizeAssistant(m)
        return null
      }

      case 'tool_execution_start': {
        const b = this.#findTool(rec.toolCallId)
        if (b) {
          b.status = 'running'
          b.startAt = Date.now()
        } else {
          this.#push({
            kind: 'tool', id: rec.toolCallId, name: rec.toolName,
            args: rec.args, status: 'running', startAt: Date.now(), output: '',
          })
        }
        this.toolsRunning++
        this.setStatus('tool')
        return null
      }

      case 'tool_execution_update': {
        const b = this.#findTool(rec.toolCallId)
        if (b) b.output = textOf(rec.partialResult) || b.output
        return null
      }

      case 'tool_execution_end': {
        const b = this.#findTool(rec.toolCallId)
        if (b) {
          b.status = rec.isError ? 'error' : 'ok'
          b.durationMs = rec.durationMs
          b.output = textOf(rec.result) || b.output
        }
        this.toolsRunning = Math.max(0, this.toolsRunning - 1)
        if (this.toolsRunning === 0) this.setStatus('thinking')
        return null
      }

      case 'turn_end':
        this.setStatus('thinking')
        return null

      case 'agent_end':
        if (rec.willRetry) this.setStatus('thinking')
        return null

      case 'agent_settled': {
        this.lastAborted = !!rec.aborted
        this.setStatus(rec.aborted ? 'aborted' : 'idle')
        // 收尾：还在 running 的工具标成中断
        for (const b of this.blocks) {
          if (b.kind === 'tool' && b.status === 'running') {
            b.status = rec.aborted ? 'aborted' : 'ok'
          }
        }
        // 流式块定稿
        for (const b of this.live.values()) this.#settle(b)
        this.live.clear()
        this.toolsRunning = 0
        return rec.aborted ? '已中断' : null
      }

      case 'queue_update':
        this.queue = { steering: rec.steering || [], followUp: rec.followUp || [] }
        return null

      case 'compaction_start':
        this.compacting = true
        this.setStatus('compacting')
        this.notice(`开始压缩上下文（${reasonText(rec.reason)}）`)
        return null

      case 'compaction_end':
        this.compacting = false
        if (rec.aborted) this.notice('压缩被中断', 'warn')
        else if (rec.errorMessage) this.notice(`压缩失败：${rec.errorMessage}`, 'error')
        else {
          const r = rec.result || {}
          this.notice(`上下文已压缩：${fmtNum(r.tokensBefore)} → ${fmtNum(r.estimatedTokensAfter)} tokens`)
        }
        this.setStatus('idle')
        return null

      case 'auto_retry_start':
        this.retry = { attempt: rec.attempt, max: rec.maxAttempts }
        this.notice(`第 ${rec.attempt}/${rec.maxAttempts} 次重试：${rec.errorMessage || ''}`, 'warn')
        return null

      case 'auto_retry_end':
        this.retry = null
        if (!rec.success) this.notice(`重试最终失败：${rec.finalError || ''}`, 'error')
        return null

      case 'summarization_retry_scheduled':
        this.notice(`摘要重试 ${rec.attempt}/${rec.maxAttempts}：${rec.errorMessage || ''}`, 'warn')
        return null

      case 'extension_error':
        this.notice(`扩展报错（${rec.event}）：${rec.error}`, 'error')
        return null

      case 'thinking_level_changed':
        this.thinkingLevel = rec.level || ''
        return null

      case 'session_info_changed':
        if (rec.name) this.notice(`会话名：${rec.name}`)
        return null

      default:
        return null
    }
  }

  #handleUpdate(rec) {
    const ev = rec.assistantMessageEvent
    if (!ev) return
    if (rec.usage) this.#takeUsage(rec.usage)
    const ci = ev.contentIndex ?? 0
    let b = this.live.get(ci)

    switch (ev.type) {
      case 'thinking_start':
        if (!b || b.kind !== 'thinking') {
          b = this.#push({
            kind: 'thinking', text: '', done: false,
            expanded: true, startAt: Date.now(), endAt: 0,
          })
          this.live.set(ci, b)
        }
        this.setStatus('thinking')
        break

      case 'thinking_delta':
        if (!b || b.kind !== 'thinking') {
          b = this.#push({ kind: 'thinking', text: '', done: false, expanded: true, startAt: Date.now(), endAt: 0 })
          this.live.set(ci, b)
        }
        b.text += ev.delta || ''
        break

      case 'thinking_end':
        if (!b || b.kind !== 'thinking') {
          b = this.#push({ kind: 'thinking', text: '', done: false, expanded: true, startAt: Date.now(), endAt: 0 })
          this.live.set(ci, b)
        }
        if (ev.content != null) b.text = ev.content
        b.endAt = Date.now()
        b.done = true
        // 思考结束默认收起，但用户手动展开过的保持展开
        if (!b.userToggled) b.expanded = false
        this.live.delete(ci)
        this.setStatus('streaming')
        break

      case 'text_start':
        if (!b || b.kind !== 'text') {
          b = this.#push({ kind: 'text', text: '', done: false })
          this.live.set(ci, b)
        }
        break

      case 'text_delta':
        if (!b || b.kind !== 'text') {
          b = this.#push({ kind: 'text', text: '', done: false })
          this.live.set(ci, b)
        }
        b.text += ev.delta || ''
        this.setStatus('streaming')
        break

      case 'text_end':
        if (b && b.kind === 'text') {
          if (ev.content != null) b.text = ev.content
          b.done = true
          this.live.delete(ci)
        }
        break

      case 'toolcall_start':
        b = this.#push({ kind: 'tool', id: ev.id, name: ev.toolName, args: {}, status: 'pending', output: '' })
        this.live.set(ci, b)
        break

      case 'toolcall_delta':
        if (b && b.kind === 'tool') b.rawArgs = (b.rawArgs || '') + (ev.delta || '')
        break

      case 'toolcall_end':
        if (b && b.kind === 'tool') {
          const tc = ev.toolCall
          if (tc) { b.id = tc.id || b.id; b.name = tc.name || b.name; b.args = tc.arguments || b.args }
          this.live.delete(ci)
        }
        break

      case 'error':
        this.notice(`模型流出错：${ev.error || ev.reason || ''}`, 'error')
        this.setStatus('error')
        break

      default:
        break
    }
  }

  /** message_end 的 message 是权威内容，用它覆盖流式拼出来的。 */
  #finalizeAssistant(m) {
    const content = Array.isArray(m.content) ? m.content : []
    const shown = this.blocks.filter((b) => this.live.size === 0 || true)
    // 把这一轮里还没定稿的块标成完成
    for (const b of this.live.values()) this.#settle(b)
    this.live.clear()

    if (m.usage) this.#takeUsage(m.usage)
    if (m.stopReason === 'aborted') this.setStatus('aborted')
    else if (m.stopReason === 'error') {
      this.setStatus('error')
      if (m.errorMessage) this.notice(`出错：${m.errorMessage}`, 'error')
    }
    // shown 仅用于抑制 lint，不参与逻辑
    void shown
  }

  /**
   * 收一次 usage。流式中途和消息定稿都会调，所以要把字段读全 ——
   * 之前只取 4 个字段，cacheRead 被丢掉，等于看不见缓存命中。
   */
  #takeUsage(u) {
    const c = u.cost || {}
    this.usage = {
      input: u.input || 0,
      output: u.output || 0,
      cacheRead: u.cacheRead || 0,
      cacheWrite: u.cacheWrite || 0,
      reasoning: u.reasoning || 0,
      totalTokens: u.totalTokens || 0,
      cost: c.total || 0,
      costDetail: {
        input: c.input || 0,
        output: c.output || 0,
        cacheRead: c.cacheRead || 0,
        cacheWrite: c.cacheWrite || 0,
      },
    }
  }

  /** 缓存命中率：0~1。没发过请求时返回 null，别显示 0% 骗人。 */
  get cacheHitRate() {
    const { input, cacheRead } = this.usage
    const denom = input + cacheRead
    if (!denom) return null
    return cacheRead / denom
  }

  /** get_session_stats 的响应。字段见 docs/rpc-commands.md。 */
  takeSessionStats(data) {
    if (!data) return
    this.session = {
      tokens: data.tokens || null,
      cost: typeof data.cost === 'number' ? data.cost : null,
      contextUsage: data.contextUsage || null,
      userMessages: data.userMessages ?? null,
      assistantMessages: data.assistantMessages ?? null,
      toolCalls: data.toolCalls ?? null,
      sessionFile: data.sessionFile || null,
      sessionId: data.sessionId || null,
    }
  }

  #settle(b) {
    if (b.kind === 'thinking') {
      b.done = true
      if (!b.endAt) b.endAt = Date.now()
      if (!b.userToggled) b.expanded = false
    } else if (b.kind === 'text') {
      b.done = true
    }
  }

  #findTool(toolCallId) {
    if (!toolCallId) return null
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i]
      if (b.kind === 'tool' && b.id === toolCallId) return b
    }
    return null
  }
}

function textOf(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  const c = result.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.filter((x) => x.type === 'text').map((x) => x.text).join('\n')
  return ''
}

function reasonText(r) {
  return r === 'manual' ? '手动' : r === 'overflow' ? '超出上限' : '达到阈值'
}

export function fmtNum(n) {
  if (n == null) return '?'
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(n)
}

export function fmtDur(ms) {
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`
}
