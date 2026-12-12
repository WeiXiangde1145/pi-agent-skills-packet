/**
 * lib/discover.mjs —— 找出 DSH 侧那几个东西装在哪。
 *
 * server.mjs 和 install.mjs 都要用这份逻辑，所以抽出来共一处。
 * 每个 find* 都遵循同一套规矩：环境变量优先，然后是常见 profile 布局，
 * 最后返回 null 让调用方自己决定怎么报错（不抛异常，因为缺一个不该拖垮整个进程）。
 *
 * 注意：这里不 import 任何第三方包。安装脚本和桥都在"别人的机器上跑"，
 * 少一个依赖就少一个起不来的理由。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const HOME = os.homedir()

/** DSH 会把插件装在 profile 目录下，desktop / web 是最常见的两个。 */
export const PROFILES = ['desktop', 'web']

function profileDir(profile) {
  return path.join(HOME, '.dsh', 'profiles', profile)
}

/** 在若干候选里挑第一个真实存在的。 */
function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return null
}

/**
 * purge 的 CLI 入口。它是 dsh-purge-community 包里的 bin。
 *
 * 这个位置是最容易变的：社区版、上游版、不同 profile 都可能不一样。
 * 所以 DSH_PURGE_CLI 一旦给了就绝对优先，不再猜。
 */
export function findPurgeCli() {
  return firstExisting([
    process.env.DSH_PURGE_CLI,
    ...PROFILES.map((p) => path.join(profileDir(p), 'node_modules', 'dsh-purge-community', 'bin', 'community.js')),
  ])
}

/**
 * DSH 宿主目录。
 *
 * 这个必须找对：purge 靠 DSH_BASE 认宿主，给错或没给，它会退化成
 * `level: no-host`，所有跟版本、锚点、可应用补丁数的判断全部失效。
 */
export function findDshBase() {
  return firstExisting([
    process.env.DSH_BASE,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh'),
    path.join(process.env.ProgramFiles || '', 'DeepSeek Harness', 'resources', 'app', 'dsh'),
    process.env.DSH_APP_DIR,
    // 非 Windows 上用户可能自己解包到别处，给个可覆盖的口子就够
    path.join(HOME, '.local', 'share', 'deepseek-harness', 'resources', 'app', 'dsh'),
  ])
}

/** razor 预设的 bundle patch。 */
export function findRazorPreset() {
  return firstExisting([
    process.env.DSH_RAZOR_PRESET,
    ...PROFILES.map((p) => path.join(profileDir(p), 'node_modules', 'dsh-preset-razor', 'cordis.patch.yml')),
  ])
}

/**
 * dsh-free-search 自带的 stdio MCP server。
 *
 * 这个包把 MCP 入口写在 package.json 的 bin 里（dsh-free-search-mcp），
 * 所以这里直接按路径找，不用去解析 package.json —— 找得到就用，
 * 找不到说明版本太老或没装。
 */
export function findFreeSearchServer() {
  return firstExisting([
    process.env.DSH_FREESEARCH_MCP,
    ...PROFILES.map((p) => path.join(profileDir(p), 'node_modules', 'dsh-free-search', 'bin', 'mcp.js')),
  ])
}

/**
 * bili 的 Python MCP server 与它自己的解释器。
 *
 * 这两个必须成对：mcp_server.py 依赖 bili-duty/.venv 里装的 bilibili_api，
 * 拿系统的 python 去跑会 ImportError。所以只认 venv 里的那个解释器。
 */
export function findBiliServer() {
  const script = firstExisting([
    process.env.DSH_BILI_MCP,
    path.join(HOME, '.dsh', 'bili-duty', 'mcp_server.py'),
  ])
  if (!script) return null

  const dir = path.dirname(script)
  const isWin = process.platform === 'win32'
  const python = firstExisting([
    process.env.DSH_BILI_PYTHON,
    path.join(dir, '.venv', isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python'),
  ])
  if (!python) return null

  return { script, python, cwd: dir }
}

/** 一次把全部东西探完，返回一份带 null 的报告。 */
export function discoverAll() {
  return {
    home: HOME,
    purgeCli: findPurgeCli(),
    dshBase: findDshBase(),
    razorPreset: findRazorPreset(),
    freeSearchServer: findFreeSearchServer(),
    bili: findBiliServer(),
  }
}

/** 人读的一行摘要，给启动横幅和安装脚本共用。 */
export function summarize(found) {
  const mark = (v) => (v ? v : 'MISSING')
  return [
    `purge=${mark(found.purgeCli)}`,
    `dshBase=${mark(found.dshBase)}`,
    `razor=${mark(found.razorPreset)}`,
    `freesearch=${mark(found.freeSearchServer)}`,
    `bili=${mark(found.bili ? found.bili.script : null)}`,
  ].join(' | ')
}