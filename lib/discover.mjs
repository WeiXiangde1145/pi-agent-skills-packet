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
import { spawnSync } from 'node:child_process'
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
 * dsh-prompt-zh 插件的入口。
 *
 * 它的规则文本也可以直接用内置副本，所以找不到不算致命 —— 找到了只是说明
 * 本机那份可能比仓库里的副本新。
 */
export function findPromptZhPlugin() {
  return firstExisting([
    process.env.DSH_PROMPT_ZH,
    ...PROFILES.map((p) => path.join(profileDir(p), 'node_modules', 'dsh-prompt-zh', 'index.js')),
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

/** 全局 npm 的 node_modules 根目录（按 npm 自己的 prefix 算）。 */
function globalNpmRoot() {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    })
    const root = (r.stdout || '').trim()
    if (r.status === 0 && root) return path.join(root, 'rea-agents', 'scripts', 'rea.mjs')
  } catch {}
  return null
}

/** 找本机已装的 rea-agents（REA 逆向工程 MCP server）。 */
export function findReaServer() {
  // npm 全局装的位置：Windows 在 node 目录下 node_modules；POSIX 在 ../lib/node_modules。
  const nodeDir = path.dirname(process.execPath)
  const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming')
  return firstExisting([
    process.env.DSH_REA_SERVER,
    ...PROFILES.map((p) => path.join(profileDir(p), 'node_modules', 'rea-agents', 'scripts', 'rea.mjs')),
    path.join(HOME, '.pi', 'agent', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    // 全局 npm 的实际落点：Windows 在 %APPDATA%\npm\node_modules；
    // POSIX 在 npm prefix 的 lib/node_modules，而 prefix 不一定是 node 所在目录
    // （本机 node 在 /opt/node/bin，npm prefix 是 /usr/local）——所以再跑一次 npm root -g。
    path.join(appData, 'npm', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    path.join(nodeDir, 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    globalNpmRoot(),
  ].filter(Boolean))
}

/** REA 的路由登记（mcp.json 里的 rea 项），返回 null 表示本机没装。 */
export function describeReaConfig() {
  const server = findReaServer()
  return {
    server,
    enabled: Boolean(server),
    // 默认走 deferred：288 个工具全 direct 会挤爆上下文，靠 tool_search 按需加载。
    exposure: process.env.DSH_REA_EXPOSURE || 'deferred',
    timeout: 300,
  }
}

/** 一次把全部东西探完，返回一份带 null 的报告。 */
export function discoverAll() {
  return {
    home: HOME,
    promptZhPlugin: findPromptZhPlugin(),
    freeSearchServer: findFreeSearchServer(),
    bili: findBiliServer(),
    cua: findCuaCore(),
    // firecrawl 不需要在本机找什么 —— 它是个远端 API。
    // 但「有没有配 key」决定了开 2 个工具还是 4 个，所以照样报出来。
    firecrawl: describeFirecrawlConfig(),
    rea: describeReaConfig(),
  }
}

/**
 * cua 的 core.cjs —— 本仓库 vendor 进来的，不看 DSH 脸色。
 *
 * 它能不能真的跑起来还取决于两件事（由 loadCua 在 server.mjs 里验）：
 *   ① 是不是 Windows（koffi 要加载 user32.dll）
 *   ② 有没有跑过 npm install（koffi / jpeg-js）
 * 这里只回答「文件在不在」，不越位替它做加载测试。
 */
export function findCuaCore() {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  return firstExisting([
    process.env.DSH_CUA_CORE,
    path.join(here, '..', 'vendor', 'dsh-cua', 'core.cjs'),
  ])
}

/** 人读的一行摘要，给启动横幅和安装脚本共用。 */
export function summarize(found) {
  const mark = (v) => (v ? v : 'MISSING')
  return [
    `promptzh=${mark(found.promptZhPlugin)}`,
    `freesearch=${mark(found.freeSearchServer)}`,
    `bili=${mark(found.bili ? found.bili.script : null)}`,
    `cua=${mark(found.cua)}`,
    `firecrawl=${found.firecrawl.key ? 'key' : 'nokey'}`,
    `rea=${mark(found.rea?.server || null)}`,
  ].join(' | ')
}

/**
 * firecrawl 的配置状态。
 *
 * 这里不做网络探测 —— 探测一次就得花一个 credit，而 install 脚本
 * 不该在用户不知情的时候消耗额度。只报本地看得见的事实。
 */
export function describeFirecrawlConfig() {
  const base = (process.env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev').replace(/\/+$/, '')
  const key = process.env.FIRECRAWL_API_KEY || ''
  return {
    api: base,
    key,
    selfHosted: base !== 'https://api.firecrawl.dev',
    tools: key ? 4 : 2,
  }
}