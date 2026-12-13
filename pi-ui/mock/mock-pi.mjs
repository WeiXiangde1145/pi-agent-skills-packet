/**
 * mock/mock-pi.mjs —— 假的 Pi RPC 对端。
 *
 * 存在的理由：这台开发机上没有 Pi，真跑不了。但界面的渲染、折叠、
 * 中断标记这些逻辑不能靠"看着应该对"来验证，所以造一个事件源，
 * 按 docs/json.md 里的真实形状吐记录，让整条链路跑起来。
 *
 * 它对外暴露的接口和 PiRpc 一致：send / fire / stop / closed。
 */

let n = 0
const rid = () => `m${++n}`

export function startMock({ onRecord, onSend, speed = 1 } = {}) {
  let closed = false
  let aborted = false
  const timers = new Set()
  const later = (ms, fn) => {
    const t = setTimeout(() => { timers.delete(t); if (!closed && !aborted) fn() }, ms / speed)
    timers.add(t)
    return t
  }
  const emit = (rec) => { if (!closed) onRecord?.(rec) }

  /** 中断：停掉所有待发的事件，别再往下吐。 */
  const halt = () => {
    aborted = true
    for (const t of timers) clearTimeout(t)
    timers.clear()
  }

  const respond = (cmd, data) => {
    const rec = { type: 'response', command: cmd.type, success: true }
    if (cmd.id) rec.id = cmd.id
    if (data !== undefined) rec.data = data
    emit(rec)
  }

  const MODEL = { id: 'mock/model-1', name: 'Mock Model', provider: 'mock' }

  function runPrompt(text) {
    aborted = false
    const t0 = Date.now()
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    emit({
      type: 'message_start',
      message: { role: 'user', content: text, timestamp: t0 },
    })
    emit({ type: 'message_end', message: { role: 'user', content: text, timestamp: t0 } })

    emit({
      type: 'message_start',
      message: { role: 'assistant', content: [], stopReason: 'pending', timestamp: Date.now() },
    })

    // ── 思考流 ──
    const think = '用户问的是这个仓库能不能接上 Pi。先确认 RPC 事件流里有 thinking、tool、settled 三类信号，' +
      '再看 purge 那套补丁是不是绑死在 DSH 源码锚点上。结论应该是绑死的，跨进程没有收益。'
    let ci = 0
    emit({ type: 'message_update', usage: usage(120, 1), assistantMessageEvent: { type: 'thinking_start', contentIndex: ci } })
    let i = 0
    const step = () => {
      if (i >= think.length) {
        emit({
          type: 'message_update',
          usage: usage(120, 40),
          assistantMessageEvent: { type: 'thinking_end', contentIndex: ci, content: think },
        })
        later(300, textPhase)
        return
      }
      const chunk = think.slice(i, i + 6)
      i += 6
      emit({
        type: 'message_update',
        usage: usage(120, 10 + i),
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: ci, delta: chunk },
      })
      later(70, step)
    }
    later(200, step)

    // ── 正文 + 工具调用 ──
    function textPhase() {
      const reply = '看完了。purge 那 15 个工具确实没用——它改的是 DSH 宿主文件，Pi 这边什么都不会变。先跑个命令确认一下。'
      let j = 0
      ci = 1
      emit({ type: 'message_update', usage: usage(200, 80), assistantMessageEvent: { type: 'text_start', contentIndex: ci } })
      const stepT = () => {
        if (j >= reply.length) {
          emit({
            type: 'message_update',
            usage: usage(200, 120),
            assistantMessageEvent: { type: 'text_end', contentIndex: ci, content: reply },
          })
          later(150, toolPhase)
          return
        }
        const chunk = reply.slice(j, j + 5)
        j += 5
        emit({
          type: 'message_update',
          usage: usage(200, 80 + j),
          assistantMessageEvent: { type: 'text_delta', contentIndex: ci, delta: chunk },
        })
        later(45, stepT)
      }
      stepT()
    }

    function toolPhase() {
      const callId = 'call_' + Math.random().toString(36).slice(2, 8)
      const toolName = 'bash'
      const args = { command: 'grep -rn purge server.mjs | head -5' }
      const ci2 = 2
      emit({
        type: 'message_update',
        usage: usage(200, 130),
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: ci2, id: callId, toolName },
      })
      emit({
        type: 'message_update',
        usage: usage(200, 140),
        assistantMessageEvent: { type: 'toolcall_delta', contentIndex: ci2, delta: JSON.stringify(args) },
      })
      emit({
        type: 'message_update',
        usage: usage(200, 150),
        assistantMessageEvent: {
          type: 'toolcall_end', contentIndex: ci2,
          toolCall: { type: 'toolCall', id: callId, name: toolName, arguments: args },
        },
      })
      later(100, () => {
        emit({ type: 'tool_execution_start', toolCallId: callId, toolName, args })
        later(400, () => {
          emit({
            type: 'tool_execution_update', toolCallId: callId, toolName, args,
            partialResult: { content: [{ type: 'text', text: 'server.mjs: 已无 purge 引用' }], details: {} },
          })
        })
        later(900, () => {
          emit({
            type: 'tool_execution_end', toolCallId: callId, toolName,
            result: { content: [{ type: 'text', text: 'server.mjs: 已无 purge 引用\n(exit 0)' }], details: {} },
            isError: false, durationMs: 880,
          })
          later(200, finalText)
        })
      })
    }

    function finalText() {
      const tail = '确认了，一个都没剩。这下干净了。'
      let k = 0
      const ci3 = 3
      emit({ type: 'message_update', usage: usage(220, 160), assistantMessageEvent: { type: 'text_start', contentIndex: ci3 } })
      const stepF = () => {
        if (k >= tail.length) {
          emit({ type: 'message_update', usage: usage(220, 180), assistantMessageEvent: { type: 'text_end', contentIndex: ci3, content: tail } })
          finish()
          return
        }
        emit({
          type: 'message_update', usage: usage(220, 160 + k),
          assistantMessageEvent: { type: 'text_delta', contentIndex: ci3, delta: tail.slice(k, k + 4) },
        })
        k += 4
        later(40, stepF)
      }
      stepF()
    }

    function finish() {
      emit({
        type: 'message_end',
        message: {
          role: 'assistant', content: [], api: 'mock', provider: 'mock', model: 'mock/model-1',
          usage: usage(220, 180), stopReason: 'stop', timestamp: Date.now(),
        },
      })
      emit({ type: 'turn_end', message: {}, toolResults: [] })
      emit({ type: 'agent_end', messages: [], willRetry: false })
      emit({ type: 'agent_settled', aborted: false })
    }
  }

  /**
   * 造一份像样的 usage：大部分输入走缓存（真实场景就是这样，prompt 前缀没变）。
   * cacheRead 必须非 0，否则统计面板的命中率永远是「—」，等于没测。
   */
  function usage(input, output) {
    const cacheRead = Math.round(input * 0.85)
    const fresh = input - cacheRead
    const cacheWrite = Math.round(fresh * 0.4)
    return {
      input: fresh, output, cacheRead, cacheWrite,
      reasoning: Math.round(output * 0.3),
      totalTokens: fresh + cacheRead + cacheWrite + output,
      cost: {
        input: fresh * 0.000003, output: output * 0.000015,
        cacheRead: cacheRead * 0.0000003, cacheWrite: cacheWrite * 0.00000375,
        total: fresh * 0.000003 + output * 0.000015
             + cacheRead * 0.0000003 + cacheWrite * 0.00000375,
      },
    }
  }

  const api = {
    get closed() { return closed },

    send(cmd) {
      onSend?.(cmd)
      switch (cmd.type) {
        case 'prompt': {
          respond(cmd, { disposition: 'started' })
          later(80, () => runPrompt(cmd.message))
          return Promise.resolve({ type: 'response', success: true, data: { disposition: 'started' } })
        }
        case 'get_state':
          respond(cmd, {
            model: MODEL, thinkingLevel: 'medium', isStreaming: false, isCompacting: false,
            steeringMode: 'all', followUpMode: 'one-at-a-time', sessionId: 'mock-session',
            autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
          })
          return Promise.resolve({ type: 'response', success: true, data: { model: MODEL, thinkingLevel: 'medium' } })
        case 'get_session_stats': {
          const data = {
            sessionFile: '/mock/session.jsonl', sessionId: 'mock-session',
            userMessages: 2, assistantMessages: 2, toolCalls: 1,
            toolResults: 1, totalMessages: 8,
            tokens: { input: 12400, output: 3100, cacheRead: 96000, cacheWrite: 1800, total: 113300 },
            cost: 0.0847,
            contextUsage: { tokens: 60000, contextWindow: 200000, percent: 30 },
          }
          respond(cmd, data)
          return Promise.resolve({ type: 'response', success: true, data })
        }
        case 'abort': {
          halt()
          respond(cmd)
          emit({ type: 'agent_settled', aborted: true })
          return Promise.resolve({ type: 'response', success: true })
        }
        case 'clear_queue':
          respond(cmd, { steering: [], followUp: [] })
          return Promise.resolve({ type: 'response', success: true, data: { steering: [], followUp: [] } })
        default:
          respond(cmd)
          return Promise.resolve({ type: 'response', success: true })
      }
    },

    fire(cmd) {
      onSend?.(cmd)
      if (cmd.type === 'abort') {
        halt()
        emit({ type: 'agent_settled', aborted: true })
      }
    },

    async stop() {
      closed = true
      for (const t of timers) clearTimeout(t)
      timers.clear()
    },
  }

  return api
}
