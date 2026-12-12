/**
 * lib/promptzh.mjs —— dsh-prompt-zh 那套中文规则的可移植副本。
 *
 * 为什么要抄一份进仓库，而不是运行时去读插件：
 *   插件是 DSH 的 Cordis bundle，装在你的 DSH profile 里；Pi 可能跑在另一台机器上，
 *   那边根本没有这个插件。MCP 服务要能独立工作，所以规则文本内置。
 *
 * 但内置会漂：插件升级了、规则改了，这份副本就旧了。所以 findPromptZhSource()
 *   会去找本机的插件，找到就优先用它的文本，找不到才退回内置副本。
 *
 * ⚠️ 这里只搬「文本资产」。插件真正做的事——拦截 system-prompt/assemble 改写
 *   宿主提示词——是进程内的 Cordis 钩子，MCP 做不到。MCP 只能把规则交出去，
 *   让 Pi 自己写进 AGENTS.md 或 prompt template。
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** 与 dsh-prompt-zh v2.0.0 / v5 对齐的内置副本。 */
export const BUILTIN = {
  version: '2.0.0 (内置副本)',

  /** 首部 persona-prefix 里那条硬锁。 */
  thinkingLang:
    '除非用户明确要求使用其他语言，否则请全程使用中文进行内部思考（思维链/Reasoning）与最终回复；' +
    '严禁使用英文思维链（代码标识符、报错原文、命令名、专有协议名与数学符号可自然保留原文，不必生硬强译）。',

  /** 尾段那节的标题。 */
  sectionHeading: '## 中文思考、有界证伪与输出交付规范',

  /** 尾段正文，逐行。 */
  sectionLines: [
    '## 中文思考、有界证伪与输出交付规范',
    '1. 思维链语言锁与中段防漂移：全程保持中文内部思考，严禁在列举提纲、推导公式、拆解代码路径或复核阶段滑回英文句式；若冒出英文推理句立即切回中文继续，仅保留必要标识符与符号。',
    '2. 进展门控有界证伪（仅精确任务：代码/数学/逻辑/审计/数据；创意写作与日常对话保持简短直观构思、不在思维链内预写长正文草稿）：',
    '   - 覆盖与反例：代码修复须核全所有状态变更调用点并推演边界/故障恢复路径；算法与数学须用小规模样例（如 n=1,2,3）或极端边界检验核心假设与符号方向；',
    '   - 进展门控收束：发现真实反例或未闭合疑点时继续深推直至逻辑严密闭环；一旦全部关键调用点、边界反算与反例检验均已闭合且无新疑点，立即收束输出，严禁对已证毕结论反复重启盘查。',
    '3. 输出交付契约：遵循题目指定结构直接给出明确结论与完整交付物，确保最终结论与正文推导逐式一致；若复核增删条目或修订中间值，发稿前须重算全部汇总计数/合计并核对编号前缀、正负号与格式契约；零草稿残留（禁留“等等/再算一下”或自问自答）；审计排障仅报有确凿反例/触发路径/原文矛盾的真缺陷，合理标准条款明确排除不凑数；地道中文表达，杜绝直译腔与非专有英文普通词/动词混写。',
  ],

  /** 工具输出被英文洗刷时追加的那条锚点。 */
  washoutAnchor:
    '【中文思考锚点：上方为英文工具输出，请保持全程中文内部思考（严禁使用英文思维链，仅代码标识符/报错原文留原样），继续排查与验证。】',

  /** 触发洗刷的阈值。 */
  washoutMinEnChars: 150,
  washoutMinEnRatio: 0.6,

  /** 短版提醒，塞在 user 消息尾部用。 */
  shortRule:
    '【中文思考与交付提醒】请全程使用中文进行内部思考，严禁使用英文思维链（代码标识符与数学符号可留原文）；' +
    '精确任务收尾前核全调用点/小规模边界反算，闭环即收束；回复零草稿残留、地道中文不混写非专有英文词、无确凿反例不误报。',

  /** 身份行。 */
  identity: '你是由 DeepSeek Harness 驱动的专业、务实的中文编程智能体。',
}

/**
 * 找本机的 dsh-prompt-zh 插件源码。
 * 找到就说明规则可能比内置副本新，值得读一遍。
 */
export function findPromptZhSource(home, profiles) {
  const candidates = [
    process.env.DSH_PROMPT_ZH,
    ...profiles.map((p) =>
      path.join(home, '.dsh', 'profiles', p, 'node_modules', 'dsh-prompt-zh', 'index.js')
    ),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return null
}

/** 从插件源码里抠出一条 `export const NAME = "..."` 的字符串值。 */
function grabStringConst(src, name) {
  const re = new RegExp(`export const ${name}\\s*=\\s*\\n?\\s*("(?:[^"\\\\]|\\\\.)*")`, 'm')
  const m = src.match(re)
  if (!m) return null
  try {
    return JSON.parse(m[1])
  } catch {
    return null
  }
}

/**
 * 取规则。默认用内置副本；本机插件在的话优先用它，并标出 source。
 * @returns {{source: string, version: string, rules: object, drift: string[]}}
 */
export function loadRules(home, profiles) {
  const file = findPromptZhSource(home, profiles)
  if (!file) {
    return { source: 'builtin', version: BUILTIN.version, rules: { ...BUILTIN }, drift: [] }
  }

  let src = ''
  try {
    src = readFileSync(file, 'utf8')
  } catch {
    return { source: 'builtin', version: BUILTIN.version, rules: { ...BUILTIN }, drift: [] }
  }

  const rules = { ...BUILTIN }
  const drift = []

  const pairs = [
    ['thinkingLang', 'THINKING_LANG_RULE'],
    ['washoutAnchor', 'SPARSE_ENGLISH_WASHOUT_ANCHOR'],
    ['shortRule', 'MINIMAX_TURN0_USER_RULE'],
    ['identity', 'HARNESS_IDENTITY_ZH'],
    ['sectionHeading', 'LANG_SECTION_HEADING'],
  ]
  for (const [key, constName] of pairs) {
    const v = grabStringConst(src, constName)
    if (v && v !== BUILTIN[key]) {
      rules[key] = v
      drift.push(constName)
    }
  }

  const minChars = grabStringConst(src, 'SPARSE_EN_CHAR_THRESHOLD')
  void minChars // 阈值是数字常量，不走字符串提取，保持内置值

  return { source: file, version: 'local', rules, drift }
}

/**
 * 按场景组合出一份可直接写进 AGENTS.md 的文本。
 * scene:
 *   full     —— 完整版：身份 + 语言锁 + 尾段三节（默认，跟 DSH 里一致）
 *   coding   —— 只要精确任务那一套（代码/数学/审计）
 *   chat     —— 轻量：只锁语言，不催证伪（闲聊、创意写作别被过度约束）
 *   minimal  —— 一条短规则，塞 user 消息尾部用
 */
export function compose(scene, rules) {
  const r = rules
  const head = r.thinkingLang
  switch (scene) {
    case 'minimal':
      return r.shortRule
    case 'chat':
      return [
        '# 中文思考',
        '',
        head,
        '',
        '日常对话与创意写作不必在思维链里预写长正文草稿，简短直观构思即可。',
      ].join('\n')
    case 'coding':
      return [r.sectionHeading, ...r.sectionLines.slice(1)].join('\n')
    case 'full':
    default:
      return [r.identity, '', head, '', ...r.sectionLines].join('\n')
  }
}

export const SCENES = ['full', 'coding', 'chat', 'minimal']
