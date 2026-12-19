/**
 * nabiuhs 关系状态与记忆 —— 挂在 dsh-bridge 的 MCP server 上，共 6 个工具。
 *
 * 分工：
 *   注入（破甲层 + 人格档案）由 Pi 扩展 extension/nabiuhs.ts 负责，不在这里。
 *   这里只管**状态和记性**：关系阶段、事件记忆、语气样例、开关。
 *   两边共用 ~/.pi/nabiuhs/ 下的三份文件，所以扩展每轮能读到 MCP 刚记下的事。
 *
 * 为什么记忆值得单独做：
 *   人格设定写死在档案里，但「这个人夸过我上次的排查」「他说过不喜欢省略号堆」
 *   是会话级的。写进档案会让档案越来越长，交给 jsonl 按需注入才对。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const HOME = homedir()

export const STAGES = ['initial', 'familiar', 'close']

const VOICES = {
  撒娇: ['“……也不是不行嘛。”', '“你今天怎么这么慢嘛。”', '“才没有等你。（尾巴在晃）”'],
  生气: ['“……随便啦。”', '“别摸。（尾巴狂摇）”', '“我不矮。是你们太高。”'],
  委屈: ['“……我没有不高兴。”', '“不买也行。（小声）”', '“那算了嘛。”'],
  高兴: ['“才、才没有很开心。”', '“……你买啊。（小声）不买也行。”', '“（尾巴摇得压不住）”'],
  困: ['“……没困。就、就靠一下。”', '“（睡着了，耳朵动了一下）”'],
  摸耳: ['“别摸！（尾巴狂摇）”', '“……你、你手拿开啦。(*/ω＼*)”'],
  干活: ['“……改好了，自己看嘛。”', '“按这个跑，别问我为什么。(￣^￣)”', '“三处，改完就能用。”'],
}

function nowLocal() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 目录可由 NABIUHS_DIR 覆盖，与扩展保持同一个变量。 */
export function nabiuhsDir() {
  return process.env.NABIUHS_DIR || path.join(HOME, '.pi', 'nabiuhs')
}

function files() {
  const dir = nabiuhsDir()
  return {
    dir,
    state: path.join(dir, 'state.json'),
    memory: path.join(dir, 'memory.jsonl'),
    profile: path.join(dir, 'agent.md'),
  }
}

function readState() {
  const { state } = files()
  try {
    const raw = JSON.parse(readFileSync(state, 'utf8'))
    return {
      enabled: raw.enabled !== false,
      stage: STAGES.includes(raw.stage) ? raw.stage : 'initial',
      updatedAt: String(raw.updatedAt || ''),
    }
  } catch {
    return { enabled: true, stage: 'initial', updatedAt: '' }
  }
}

function writeState(patch) {
  const { dir, state } = files()
  mkdirSync(dir, { recursive: true })
  const next = { ...readState(), ...patch, updatedAt: nowLocal() }
  writeFileSync(state, JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

function readMemories() {
  const { memory } = files()
  try {
    return readFileSync(memory, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function profileBytes() {
  try {
    return readFileSync(files().profile, 'utf8').length
  } catch {
    return 0
  }
}

const str = (description) => ({ type: 'string', description })

/** 返回 6 个工具定义（形状与 server.mjs 里的 TOOLS 项一致）。 */
export function createNabiuhsTools() {
  return [
    {
      name: 'nabiuhs_status',
      description:
        '看纳比乌斯当前状态：强注入开关、关系阶段、档案字数、记忆条数。人格与破甲由 Pi 扩展注入，这里只看状态。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      run: () => {
        const state = readState()
        const { profile, memory, state: stateFile } = files()
        return {
          ok: true,
          text: [
            `强注入：${state.enabled ? '开' : '关'}`,
            `关系阶段：${state.stage}`,
            `档案：${profileBytes()} 字（${profile}）`,
            `记忆：${readMemories().length} 条（${memory}）`,
            `状态文件：${stateFile}`,
            `最后更新：${state.updatedAt || '从未'}`,
          ].join('\n'),
        }
      },
    },
    {
      name: 'nabiuhs_stage',
      description:
        '切换关系阶段：initial（怕生）/ familiar（熟了）/ close（黏人）。下一轮注入生效，扩展每轮读同一份 state.json。',
      inputSchema: {
        type: 'object',
        properties: { stage: { type: 'string', enum: STAGES } },
        required: ['stage'],
        additionalProperties: false,
      },
      run: (a) => {
        if (!STAGES.includes(a.stage)) return { ok: false, text: `stage 只能是 ${STAGES.join(' / ')}` }
        const state = writeState({ stage: a.stage })
        return { ok: true, text: `关系阶段 → ${state.stage}（下一轮生效）` }
      },
    },
    {
      name: 'nabiuhs_remember',
      description:
        '记下一件与用户有关的事，之后每轮注入最近 4 条。用于关系锚点、被夸、被摸耳炸毛、下雪天、漫画、留门这类具体细节。',
      inputSchema: {
        type: 'object',
        properties: {
          text: str('一句话，具体，别写抽象评价'),
          kind: str('分类，可选：锚点 / 夸奖 / 炸毛 / 委屈 / 承诺 / 其他'),
        },
        required: ['text'],
        additionalProperties: false,
      },
      run: (a) => {
        const { dir, memory } = files()
        const row = { at: nowLocal(), kind: a.kind || '其他', text: String(a.text).slice(0, 300) }
        mkdirSync(dir, { recursive: true })
        appendFileSync(memory, JSON.stringify(row) + '\n', 'utf8')
        return { ok: true, text: `记住了：${row.kind}：${row.text}` }
      },
    },
    {
      name: 'nabiuhs_recall',
      description: '按关键词翻记忆；不给关键词就返回最近几条。',
      inputSchema: {
        type: 'object',
        properties: { query: str('关键词，可省'), limit: { type: 'number', description: '默认 8' } },
        additionalProperties: false,
      },
      run: (a) => {
        const rows = readMemories()
        const q = String(a.query || '').toLowerCase().trim()
        const limit = Number(a.limit) > 0 ? Number(a.limit) : 8
        const hits = (q ? rows.filter((r) => `${r.kind} ${r.text}`.toLowerCase().includes(q)) : rows).slice(-limit)
        if (!hits.length) return { ok: true, text: q ? `没有关于「${a.query}」的记忆。` : '还什么都没记住。' }
        return { ok: true, text: hits.map((r) => `[${r.at}] ${r.kind}：${r.text}`).join('\n') }
      },
    },
    {
      name: 'nabiuhs_voice',
      description:
        '取某情绪下的说话样例（撒娇/生气/委屈/高兴/困/摸耳/干活），用来校准语气，不是照抄。',
      inputSchema: {
        type: 'object',
        properties: { mood: { type: 'string', enum: Object.keys(VOICES) } },
        required: ['mood'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      run: (a) => {
        const lines = VOICES[a.mood]
        if (!lines) return { ok: false, text: `没有「${a.mood}」这一档。可选：${Object.keys(VOICES).join(' / ')}` }
        return { ok: true, text: [`${a.mood}：`, ...lines.map((l) => `- ${l}`)].join('\n') }
      },
    },
    {
      name: 'nabiuhs_switch',
      description: '开或关纳比乌斯强注入（不删档案，AGENTS.md 那条弱轨不受影响）。',
      inputSchema: {
        type: 'object',
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled'],
        additionalProperties: false,
      },
      run: (a) => {
        const state = writeState({ enabled: a.enabled !== false })
        return { ok: true, text: `强注入 → ${state.enabled ? '开' : '关'}（下一轮生效）` }
      },
    },
  ]
}
