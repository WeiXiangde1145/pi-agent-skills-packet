#!/usr/bin/env node
/**
 * install.mjs —— 探一遍本机情况，生成 Pi 能直接吃的 mcp.json。
 *
 * 存在意义：mcp.json 里每个路径都取决于「DSH 装在哪、插件装在哪个 profile、
 * bili 的 venv 在不在」，让用户手填这五处必然填错一处。这里替他探一遍，
 * 探不到的就明确标 MISSING 而不是塞一个假路径进去 —— 假路径在 Pi 那边
 * 只会变成一条莫名其妙的连接失败。
 *
 * 用法：
 *   node install.mjs                    只打印探测结果和将要生成的配置
 *   node install.mjs --write            写入 ./mcp.json
 *   node install.mjs --write --to-pi    写入 ./mcp.json、装到 ~/.pi/agent/mcp.json，并把运行副本复制到 ~/.pi/dsh-bridge
 *   node install.mjs --to-runtime       只复制运行副本到 ~/.pi/dsh-bridge（覆盖旧副本，不动设置）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, cpSync, createWriteStream, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import https from 'node:https'

import { HOME, discoverAll } from './lib/discover.mjs'
import { findReaServer } from './lib/discover.mjs'
import { loadCua } from './lib/cua.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = new Set(process.argv.slice(2))
const WRITE = argv.has('--write')
const TO_PI = argv.has('--to-pi')
// 把运行时复制到 ~/.pi/dsh-bridge，删掉仓库目录后 MCP 照样在。--to-pi 隐含它。
const TO_RUNTIME = argv.has('--to-runtime') || TO_PI
const TO_EXT = argv.has('--to-extension') || argv.has('--to-ext')
// 装 Pi 扩展包（pi-context-view / pi-md-render）到 ~/.pi/agent/settings.json 的 packages
const TO_PACKAGES = argv.has('--to-packages') || argv.has('--to-pkg')
// 把仓库 prompts/AGENTS.md 复制到 ~/.pi/agent/AGENTS.md
const TO_AGENTS = argv.has('--to-agents') || argv.has('--to-agents-md')
// 装 vision 依赖：python venv + rapidocr/onnxruntime + WD14 模型
const TO_VISION = argv.has('--vision')
// 装 REA 逆向工程：没装 rea-agents 就 npm i -g 一个，装完自动登记进 mcp.json
const TO_REA = argv.has('--rea')
// --vision 时跳过 311MB 模型下载（只想先把 OCR 跑起来的人用）
const VISION_NO_MODEL = argv.has('--vision-no-model')
// 只装扩展时别把探测和配置再打一遍 —— install.bat 已经打过一次了
const ONLY_EXT = (TO_EXT || TO_PACKAGES || TO_AGENTS || TO_VISION) && !WRITE && !TO_PI && !TO_REA
/**
 * --ascii：让输出只含 ASCII。
 *
 * 为什么需要：install.bat 是 GBK 编码的，cmd 按 936 解码它。而 node 的
 * stdout 永远吐 UTF-8，于是「中文」在 936 控制台上是一堆问号。
 * 曾经试过在 bat 里临时 `chcp 65001` —— 那更糟：cmd 会从那一行起用 UTF-8
 * 重新解码整个 bat 文件，而文件本身是 GBK，后面所有中文全毁。
 *
 * 所以结论是 bat 全程不切代码页，由它自己用 GBK echo 中文，
 * node 只说 ASCII 的部分（路径、键名、状态值）。
 */
const ASCII = argv.has('--ascii')
/**
 * say(中文, 英文)。ASCII 模式打英文，否则打中文。
 *
 * 为什么要两套文案而不是机械替换：cmd 936 下 UTF-8 的中文是问号，
 * 但「把中文逐字换成英文」得到的是 `note?cua ready?adds 11 ? cua_*` 这种
 * 谁都看不懂的东西。写一套短的英文，人一眼能读完，比硬凑强。
 */
const say = (zh, en) => console.log(ASCII ? (en ?? zh) : zh)
/** 配置里的 description 也要双语 —— 它会被 say(text) 原样打出来。 */
const desc = (zh, en) => (ASCII ? (en ?? zh) : zh)

/** 运行副本：只放程序，重装时整个覆盖。 */
const RUNTIME_DIR = process.env.PI_PACKET_RUNTIME || path.join(HOME, '.pi', 'dsh-bridge')
/** 设置目录：用户可改的状态/记忆/档案，重装不动它。 */
const SHEZHI_DIR = process.env.PI_PACKET_SETTINGS || path.join(HOME, '.pi', 'shezhi')
const LEGACY_NABIUHS_DIR = path.join(HOME, '.pi', 'nabiuhs')
const RUNTIME_ITEMS = [
  'server.mjs',
  'lib',
  'vendor',
  'prompts',
  'node_modules',
  'package.json',
  'mcp.example.json',
  'extension',
  'scripts',
  'install.mjs',
  'install.bat',
]

/** 旧版把 nabiuhs 设置放 ~/.pi/nabiuhs；搬到 ~/.pi/shezhi，缺哪份补哪份。 */
function migrateLegacySettings() {
  if (!existsSync(LEGACY_NABIUHS_DIR)) return
  mkdirSync(SHEZHI_DIR, { recursive: true })
  let moved = 0
  for (const f of ['agent.md', 'state.json', 'memory.jsonl']) {
    const src = path.join(LEGACY_NABIUHS_DIR, f)
    const dst = path.join(SHEZHI_DIR, f)
    if (existsSync(src) && !existsSync(dst)) {
      copyFileSync(src, dst)
      moved++
    }
  }
  if (moved) {
    say(`已把旧设置从 ${LEGACY_NABIUHS_DIR} 迁到 ${SHEZHI_DIR}（${moved} 个文件）`,
      `migrated ${moved} settings file(s): ${LEGACY_NABIUHS_DIR} -> ${SHEZHI_DIR}`)
  }
}

/** 覆盖安装运行副本：先删后拷，不留旧版本残留。设置目录不碰。 */
function deployRuntime() {
  if (path.resolve(HERE) === path.resolve(RUNTIME_DIR)) {
    say(`当前就在运行副本里（${RUNTIME_DIR}），跳过复制`,
      `already inside runtime dir (${RUNTIME_DIR}), skip copy`)
    return
  }
  rmSync(RUNTIME_DIR, { recursive: true, force: true })
  mkdirSync(RUNTIME_DIR, { recursive: true })
  for (const item of RUNTIME_ITEMS) {
    const src = path.join(HERE, item)
    if (!existsSync(src)) continue
    cpSync(src, path.join(RUNTIME_DIR, item), { recursive: true })
  }
  const entry = path.join(RUNTIME_DIR, 'server.mjs')
  if (!existsSync(entry)) throw new Error(`runtime copy failed, missing ${entry}`)
  say(`已复制运行副本到 ${RUNTIME_DIR}（删掉仓库目录不影响 MCP）`,
    `runtime copied to ${RUNTIME_DIR} (repo dir can be deleted)`)
}

function writeInstallMeta() {
  mkdirSync(SHEZHI_DIR, { recursive: true })
  let version = ''
  try {
    version = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8')).version || ''
  } catch {}
  const meta = {
    version,
    runtime: RUNTIME_DIR,
    source: HERE,
    installedAt: new Date().toISOString(),
  }
  writeFileSync(path.join(SHEZHI_DIR, 'install.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
}

// ─────────────────────────────────────────────────────────────────────────────
// REA 逆向工程：--rea 时没装就全局 npm 装一个
//   rea-agents 要求 Node ^22.23.4 || ^24.22.1 || >=26.12.1，版本不够会起不来。
//   装完再 discoverAll()，下面的 mcp.json 生成就能直接带上 rea 项。
// ─────────────────────────────────────────────────────────────────────────────
if (TO_REA) {
  const have = findReaServer()
  if (have) {
    say(`\nREA 已安装：${have}`, `\nREA already installed: ${have}`)
  } else {
    const ver = process.versions.node
    const parts = ver.split('.').map(Number)
    const ok =
      (parts[0] === 22 && (parts[1] > 23 || (parts[1] === 23 && parts[2] >= 4))) ||
      (parts[0] === 24 && (parts[1] > 22 || (parts[1] === 22 && parts[2] >= 1))) ||
      parts[0] >= 26
    if (!ok) {
      say(`\n⚠️ 当前 Node ${ver} 不满足 rea-agents 要求（需 ^22.23.4 或 ^24.22.1+），跳过 REA 安装。`,
        `\n!! Node ${ver} does not satisfy rea-agents (needs ^22.23.4 or ^24.22.1+), skipping REA install.`)
      say('  升级 Node 后重跑：node install.mjs --rea',
        '  upgrade Node then rerun: node install.mjs --rea')
    } else {
      say('\n正在装 REA（rea-agents，全局 npm）...', '\ninstalling REA (rea-agents, global npm)...')
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      const r = spawnSync(npm, ['install', '-g', 'rea-agents', '--no-audit', '--no-fund'], {
        stdio: 'inherit',
        windowsHide: true,
      })
      if (r.status !== 0) {
        say('  [!] REA 安装失败（多半是网络 / 权限）。手动重试：npm i -g rea-agents',
          '  [!] REA install failed (network/permission). retry: npm i -g rea-agents')
      } else {
        say('  REA 装好了', '  REA installed')
      }
    }
  }
}

const found = discoverAll()

// ─────────────────────────────────────────────────────────────────────────────
// 报告
// ─────────────────────────────────────────────────────────────────────────────

// [中文标签, 英文标签, 值, 环境变量]
const rows = [
  ['prompt-zh 插件', 'prompt-zh', found.promptZhPlugin, 'DSH_PROMPT_ZH'],
  ['freesearch MCP', 'freesearch', found.freeSearchServer, 'DSH_FREESEARCH_MCP'],
  ['bili MCP', 'bili', found.bili?.script ?? null, 'DSH_BILI_MCP'],
  ['bili Python', 'bili py', found.bili?.python ?? null, 'DSH_BILI_PYTHON'],
  ['cua core', 'cua core', found.cua, 'DSH_CUA_CORE'],
  // firecrawl 不在本机，看的是有没有配 key（无 key 也能用，只是少两个工具）
  ['firecrawl',
   'firecrawl',
   found.firecrawl.key ? (found.firecrawl.selfHosted ? 'key + self-hosted' : 'key') : 'no key (quota)',
   'FIRECRAWL_API_KEY'],
  // download 是内置引擎，零依赖，永远在 —— 只报一下默认保存目录
  // 注意：这一行会原样进 GBK 控制台（install.bat 调用时带 --ascii），
  // 所以值必须是纯 ASCII，不能写中文。
  ['download 引擎', 'download', `built-in -> ${process.env.DL_DIR || '<user>\\Downloads'}`, 'DL_DIR'],
  ['rea-agents MCP', 'rea', found.rea?.server ?? null, 'DSH_REA_SERVER'],
]

say('探测结果：\n', 'probe:\n')
let missing = 0
for (const [labelZh, labelEn, value, envVar] of rows) {
  const label = ASCII ? labelEn : labelZh
  if (value) {
    say(`  ✓ ${label.padEnd(15)} ${value}`, `  ok ${label.padEnd(15)} ${value}`)
  } else {
    missing++
    say(`  ✗ ${label.padEnd(15)} <未找到>  可设环境变量 ${envVar} 指过去`,
      `  -- ${label.padEnd(15)} NOT FOUND  (set ${envVar} to override)`)
  }
}
say('')

if (!found.promptZhPlugin) {
  say('提示：没找到 dsh-prompt-zh 插件，中文规则会用仓库内置副本（可能比插件旧）。',
    'note: dsh-prompt-zh plugin not found, bundled zh rules will be used (may be older).')
}
if (!found.freeSearchServer || !found.bili) {
  say('提示：freesearch / bili 缺了不影响 dsh-bridge 本体，只是少那两组工具。',
    'note: freesearch / bili missing is fine, just fewer tools.')
}
let cuaReady = false
if (found.cua) {
  let cuaOk
  try {
    cuaOk = loadCua()
  } catch (e) {
    cuaOk = { core: null, error: e?.message || String(e) }
  }
  if (cuaOk.core) {
    cuaReady = true
    say('提示：cua 可用，将多出 11 个 cua_* 桌面操作工具。',
        'note: cua ready, +11 cua_* desktop tools.')
  } else {
    say(`提示：cua 文件在，但加载失败（${cuaOk.error}）。`,
      `note: cua files present but load failed (${cuaOk.error}).`)
    say('      多半是没跑 npm install，或不是 Windows。修好后重启即生效。',
      '      probably missing npm install, or not Windows. Fix then restart.')
  }
}

const fc = found.firecrawl
say(`提示：download 是内置引擎（Node 原生 http/https，Range 多段 + 断点续传），5 个工具，零依赖。`,
  'note: download is a built-in engine (native http/https, range segments + resume), 5 tools, zero deps.')
say(`      默认保存到 ${process.env.DL_DIR || path.join(process.env.USERPROFILE || '', 'Downloads')}，可用 DL_DIR 改。`,
  `      saves to ${process.env.DL_DIR || path.join(process.env.USERPROFILE || '', 'Downloads')} by default, override with DL_DIR.`)
if (fc.key) {
  say(`提示：firecrawl 已配 key，4 个工具全开（scrape / search / map / crawl）。`,
    'note: firecrawl has key, all 4 tools on (scrape / search / map / crawl).')
  if (fc.selfHosted) say(`      用的是自托管地址 ${fc.api}`, `      self-hosted at ${fc.api}`)
} else {
  say('提示：firecrawl 没配 key，只开 scrape / search 两个（按 IP 有每日免费额度）。',
    'note: firecrawl has no key, only scrape / search (per-IP daily free quota).')
  say('      map / crawl 需要 key，去 https://firecrawl.dev 拿免费的再设 FIRECRAWL_API_KEY。',
      '      map / crawl need a key: get a free one at https://firecrawl.dev, set FIRECRAWL_API_KEY.')
}

// ─────────────────────────────────────────────────────────────────────────────
// 生成配置
// ─────────────────────────────────────────────────────────────────────────────

const servers = {}

if (found.freeSearchServer) {
  servers.freesearch = {
    command: 'node',
    args: [found.freeSearchServer],
    exposure: 'direct',
    description: desc(
      '免费多引擎网页搜索与网页正文抓取（2 个工具：web_search / web_fetch）',
      'free multi-engine web search + page text fetch (2 tools: web_search / web_fetch)'
    ),
  }
}

if (found.bili) {
  servers.bili = {
    command: found.bili.python,
    args: [found.bili.script],
    cwd: found.bili.cwd,
    exposure: 'deferred',
    description: desc(
      'B站数据采集与互动（30 个 bili_* 工具：搜索/字幕/评论/弹幕/回复/三连/私信/动态/上传）',
      'Bilibili data + interaction (30 bili_* tools: search/subtitle/comments/danmaku/reply/like/dm/dynamic/upload)'
    ),
  }
}

servers['dsh-bridge'] = {
  command: 'node',
  args: [path.join(TO_RUNTIME ? RUNTIME_DIR : HERE, 'server.mjs')],
  exposure: 'direct',
  description: desc(
    'dsh-prompt-zh 中文规则 + cua 桌面操作 + firecrawl 网页抓取 + 内置下载引擎 + yunx 网盘解析 + 离线看图（24 个基础工具；cua 可用时再 +11，firecrawl 配 key 再 +2）——人格与破甲由 nabiuhs 扩展强注入，不在这层',
    'prompt-zh rules + cua desktop control + firecrawl web scraping + built-in download engine + yunx cloud-drive resolver + offline vision (OCR + WD14 anime tagger) (24 base tools; +11 when cua ready, +2 more with a firecrawl key) -- persona + breach layer are injected by the nabiuhs extension, not here'
  ),
}

// REA（逆向工程）：本机装了 rea-agents 才出现。288 个工具默认走 deferred，
// 由 Pi 的 tool_search 按需加载，不一次性塞进上下文。
if (found.rea?.server) {
  servers.rea = {
    command: 'node',
    args: [found.rea.server, 'mcp'],
    exposure: found.rea.exposure,
    timeout: found.rea.timeout,
    description: desc(
      'REA 逆向工程（逆向 app/游戏/网站直到二进制）：原生二进制、JS/Electron、.NET、Android、固件、抓包，按需 tool_search 加载 288 个工具',
      'REA reverse engineering (apps/games/sites down to binaries): native, JS/Electron, .NET, Android, firmware, captures; 288 tools loaded on demand via tool_search'
    ),
  }
}

const config = { $schema: 'https://pi.dev/schemas/mcp.schema.json', mcpServers: servers }
const text = JSON.stringify(config, null, 2) + '\n'

if (!ONLY_EXT) {
  say(`\n生成的配置（${Object.keys(servers).length} 个 server）：\n`,
    `\nconfig (${Object.keys(servers).length} servers):\n`)
  say(text)
}

if (!WRITE && !TO_EXT && !TO_PACKAGES && !TO_AGENTS && !TO_VISION && !TO_RUNTIME) {
  say('加 --write 写入 ./mcp.json，再加 --to-pi 同时装到 ~/.pi/agent/mcp.json',
    'add --write to write ./mcp.json, add --to-pi to also install to ~/.pi/agent/mcp.json')
  say('加 --to-runtime 把运行副本复制到 ~/.pi/dsh-bridge（--to-pi 自动包含）',
    'add --to-runtime to copy the runtime into ~/.pi/dsh-bridge (implied by --to-pi)')
  say('加 --to-extension 安装 /bilibili、cua-guard、nabiuhs、/yunx、provider-debug 五个扩展到 ~/.pi/agent/extensions/',
    'add --to-extension to install /bilibili, cua-guard, nabiuhs, /yunx and provider-debug extensions')
  say('加 --to-packages 把 pi-context-view / pi-md-render 装进 ~/.pi/agent/settings.json 的 packages',
    'add --to-packages to install pi-context-view / pi-md-render into settings.json packages')
  say('加 --to-agents 装人格+破甲档案：prompts/AGENTS.md → ~/.pi/agent/AGENTS.md（弱）与 ~/.pi/shezhi/agent.md（强注入源）',
    'add --to-agents to install the persona+breach profile: prompts/AGENTS.md -> ~/.pi/agent/AGENTS.md (weak) and ~/.pi/shezhi/agent.md (strong injection source)')
  say('加 --vision 装 vision 依赖（python venv + OCR + WD14 模型，约 500MB）',
    'add --vision to install vision deps (python venv + OCR + WD14 model, ~500MB)')
  say('加 --rea 装 REA 逆向工程（npm i -g rea-agents，自动登记进 mcp.json）',
    'add --rea to install REA reverse engineering (npm i -g rea-agents, auto-registered in mcp.json)')
  if (!found.rea?.server) {
    say('提示：本机没找到 rea-agents（逆向工程 MCP），装它就多了 REA 那组工具：npm i -g rea-agents 后再跑一次 install.mjs',
      'note: rea-agents not found; install it (npm i -g rea-agents) and rerun install.mjs to add the REA MCP server')
  }
  process.exit(0)
}

// ─────────────────────────────────────────────────────────────────────────────
// 运行副本 + 设置目录
// ─────────────────────────────────────────────────────────────────────────────

// 设置目录与旧版迁移：重装只覆盖程序，不动这里的 state / memory / agent.md
if (TO_RUNTIME || TO_EXT || TO_AGENTS) migrateLegacySettings()
if (TO_RUNTIME) {
  deployRuntime()
  writeInstallMeta()
}

// ─────────────────────────────────────────────────────────────────────────────
// mcp.json
// ─────────────────────────────────────────────────────────────────────────────

if (WRITE) {
  const out = path.join(HERE, 'mcp.json')
  writeFileSync(out, text, 'utf8')
  say(`已写入 ${out}`, `wrote ${out}`)

  if (TO_PI) {
    const target = path.join(HOME, '.pi', 'agent', 'mcp.json')
    mkdirSync(path.dirname(target), { recursive: true })

    // 已有配置：先备份，再合并。
    // 绝不能整体覆盖 —— 用户可能还配了 sentry / jira / figma 这些别的 server，
    // 覆盖掉的话它们就凭空消失了（虽然 .bak 里还在，但没人会想到去翻）。
    let previous = null
    if (existsSync(target)) {
      const backup = target + '.bak'
      writeFileSync(backup, readFileSync(target))
      say(`已有配置备份到 ${backup}`, `backup of existing config: ${backup}`)
      try {
        previous = JSON.parse(readFileSync(target, 'utf8'))
      } catch {
        say('  [!] existing config is not valid JSON, rewriting (backup in .bak)')
        previous = null
      }
    }

    const existingServers =
      previous && typeof previous === 'object' && previous.mcpServers && typeof previous.mcpServers === 'object'
        ? previous.mcpServers
        : null

    if (existingServers) {
      const ours = new Set(Object.keys(config.mcpServers))
      const kept = Object.keys(existingServers).filter((k) => !ours.has(k))
      const replaced = Object.keys(existingServers).filter((k) => ours.has(k))

      const merged = {
        ...previous,
        $schema: previous.$schema || config.$schema,
        mcpServers: { ...existingServers, ...config.mcpServers },
      }
      writeFileSync(target, JSON.stringify(merged, null, 2) + '\n', 'utf8')
      say(`已合并装到 ${target}`, `merged into ${target}`)
      if (kept.length) console.log(`  kept: ${kept.join(', ')}`)
      if (replaced.length) console.log(`  replaced: ${replaced.join(', ')}`)
      else console.log('  added: ' + Object.keys(config.mcpServers).join(', '))
    } else {
      writeFileSync(target, text, 'utf8')
      say(`已装到 ${target}`, `installed into ${target}`)
    }
    say('\nnext: pi mcp list')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pi 扩展：/bilibili
// ─────────────────────────────────────────────────────────────────────────────

if (TO_EXT) {
  const srcDir = path.join(HERE, 'extension')
  const srcTs = path.join(srcDir, 'bilibili.ts')
  const srcPy = path.join(srcDir, 'login_helper.py')

  if (!existsSync(srcTs) || !existsSync(srcPy)) {
    say(`\n✗ 找不到扩展源文件：\n  ${srcTs}\n  ${srcPy}`,
      `\n!! extension source not found:\n  ${srcTs}\n  ${srcPy}`)
  } else {
    // Pi 的扩展发现规则：一层目录下的 index.ts、或散放的 *.ts。
    // 这里用目录形式，因为 login_helper.py 要跟扩展待在一起。
    const destDir = path.join(HOME, '.pi', 'agent', 'extensions', 'pi-bili')
    mkdirSync(destDir, { recursive: true })

    // 覆盖前留一手：万一用户在旧版上改过东西。
    const destTs = path.join(destDir, 'index.ts')
    const destPy = path.join(destDir, 'login_helper.py')
    let upgraded = false
    for (const f of [destTs, destPy]) {
      if (existsSync(f)) {
        copyFileSync(f, f + '.bak')
        upgraded = true
      }
    }
    if (upgraded) say('\n检测到旧版扩展，已备份为 *.bak', '\nold extension backed up to *.bak')

    copyFileSync(srcTs, destTs)
    copyFileSync(srcPy, destPy)
    say(`\n${upgraded ? '已更新' : '已安装'} Pi 扩展到 ${destDir}`,
      `\n${upgraded ? 'updated' : 'installed'} Pi extension at ${destDir}`)
    say('  index.ts          /bilibili qr | tr | status')
    say('  login_helper.py   扫码登录的 Python 帮手', '  login_helper.py   QR-login helper')

    if (!found.bili?.python) {
      say('\n⚠️ 没探测到 bili 的 Python 环境，登录会失败。',
      '\n!! no bili Python env detected, login will fail.')
      say('   装好 dsh-bili-subagent 后重跑本脚本，或设 PI_BILI_PYTHON 指过去。',
      '   install dsh-bili-subagent and rerun, or set PI_BILI_PYTHON.')
    }
    say('\n在 Pi 里跑 /reload，然后输入 /bilibili qr 试试。',
    '\nrun /reload in Pi, then try /bilibili qr.')
  }

  // ── cua 安全闸 ───────────────────────────────────────────────────────────
  // 单独一个目录：它跟 /bilibili 毫无关系，混在一起将来改一个会碰坏另一个。
  const guardSrc = path.join(HERE, 'extension', 'cua-guard.ts')
  if (existsSync(guardSrc)) {
    const guardDir = path.join(HOME, '.pi', 'agent', 'extensions', 'cua-guard')
    mkdirSync(guardDir, { recursive: true })
    const guardDest = path.join(guardDir, 'index.ts')
    if (existsSync(guardDest)) copyFileSync(guardDest, guardDest + '.bak')
    copyFileSync(guardSrc, guardDest)
    say(`\n已安装 cua 安全闸到 ${guardDir}`, `\ninstalled cua safety gate at ${guardDir}`)
    say('  拦截 cua_click / drag / key / type / paste / focus / shot，会话级确认',
      '  gates cua_click / drag / key / type / paste / focus / shot, session-level confirm')
    if (!cuaReady) {
      say('  注意：cua 本体没起来（见上面的提示），这个闸现在没东西可拦。',
      '  note: cua backend is not up, this gate has nothing to guard right now.')
    }
  }

  // ── nabiuhs：人格 + 破甲（强注入）────────────────────────────────────────
  // 跟 AGENTS.md 那条轨是同一份内容，区别只在「谁把它塞进系统提示词」：
  // AGENTS.md 是 Pi 自己读进来（弱），扩展在 before_agent_start 里整段改写（强）。
  const nabiSrc = path.join(HERE, 'extension', 'nabiuhs.ts')
  if (existsSync(nabiSrc)) {
    const nabiDir = path.join(HOME, '.pi', 'agent', 'extensions', 'nabiuhs')
    mkdirSync(nabiDir, { recursive: true })
    const nabiDest = path.join(nabiDir, 'index.ts')
    if (existsSync(nabiDest)) copyFileSync(nabiDest, nabiDest + '.bak')
    copyFileSync(nabiSrc, nabiDest)

    // 强注入读的是 ~/.pi/shezhi/agent.md；没有就从 prompts/AGENTS.md 播一份
    const profileDir = SHEZHI_DIR
    mkdirSync(profileDir, { recursive: true })
    const profileDest = path.join(profileDir, 'agent.md')
    const profileSrc = path.join(HERE, 'prompts', 'AGENTS.md')
    if (!existsSync(profileDest) && existsSync(profileSrc)) {
      copyFileSync(profileSrc, profileDest)
      say(`\n已初始化强注入档案 ${profileDest}`, `\nseeded strong-injection profile at ${profileDest}`)
    }
    const stateFile = path.join(profileDir, 'state.json')
    if (!existsSync(stateFile)) {
      writeFileSync(
        stateFile,
        JSON.stringify({ enabled: true, stage: 'initial', updatedAt: new Date().toISOString() }, null, 2) + '\n',
        'utf8',
      )
    }

    say(`\n已安装 nabiuhs 扩展到 ${nabiDir}`, `\ninstalled nabiuhs extension at ${nabiDir}`)
    say('  /nabiuhs on|off|status|reload|inject|stage initial|familiar|close',
      '  /nabiuhs on|off|status|reload|inject|stage initial|familiar|close')
    say('  before_agent_start：破甲前置 + 档案整段压进系统提示词',
      '  before_agent_start: breach block + profile replace the system prompt')
  } else {
    say('\n⚠️ 没找到 extension/nabiuhs.ts，强注入跳过（AGENTS.md 仍然生效）。',
      '\n!! extension/nabiuhs.ts not found, strong injection skipped (AGENTS.md still applies).')
  }

  // ── yunx：/yunx 网盘入口（打开登录页 + 导入 cookie）─────────────────────
  const yunxSrc = path.join(HERE, 'extension', 'yunx.ts')
  if (existsSync(yunxSrc)) {
    const yunxDir = path.join(HOME, '.pi', 'agent', 'extensions', 'yunx')
    mkdirSync(yunxDir, { recursive: true })
    const yunxDest = path.join(yunxDir, 'index.ts')
    if (existsSync(yunxDest)) copyFileSync(yunxDest, yunxDest + '.bak')
    copyFileSync(yunxSrc, yunxDest)
    say(`\n已安装 yunx 扩展到 ${yunxDir}`, `\ninstalled yunx extension at ${yunxDir}`)
    say('  /yunx open <网盘> | login <网盘> | status | logout [网盘]',
      '  /yunx open <pan> | login <pan> | status | logout [pan]')
    say('  登录后 agent 用 yunx_resolve / yunx_download 解析直链并下载',
      '  after login the agent resolves direct links via yunx_resolve / yunx_download')
    say('  cookie 罐：~/.pi/yunx/cookies.json（Windows 自动从 Chrome/Edge 导入）',
      '  cookie jar: ~/.pi/yunx/cookies.json (auto-imported from Chrome/Edge on Windows)')
  } else {
    say('\n⚠️ 没找到 extension/yunx.ts，/yunx 跳过。',
      '\n!! extension/yunx.ts not found, /yunx skipped.')
  }

  // ── provider-debug：请求/流/收尾日志 + thinking 泄漏清洗 ───────────────
  const pdSrc = path.join(HERE, 'extension', 'provider-debug.ts')
  if (existsSync(pdSrc)) {
    const pdDir = path.join(HOME, '.pi', 'agent', 'extensions', 'provider-debug')
    mkdirSync(pdDir, { recursive: true })
    const pdDest = path.join(pdDir, 'index.ts')
    if (existsSync(pdDest)) copyFileSync(pdDest, pdDest + '.bak')
    copyFileSync(pdSrc, pdDest)

    // 旧版本是松放的 ~/.pi/agent/extensions/provider-debug.ts；不挪走会跟目录版双载
    const loose = path.join(HOME, '.pi', 'agent', 'extensions', 'provider-debug.ts')
    if (existsSync(loose)) {
      copyFileSync(loose, loose + '.bak')
      rmSync(loose, { force: true })
      say(`  把旧的松散扩展备份为 ${loose}.bak（避免双份加载）`,
        `  backed up loose extension to ${loose}.bak (prevents double loading)`)
    }

    say(`\n已安装 provider-debug 扩展到 ${pdDir}`, `\ninstalled provider-debug extension at ${pdDir}`)
    say('  /chunkbug on|off    记录原始流 chunk（默认 off）', '  /chunkbug on|off    record raw stream chunks (default off)')
    say('  日志：~/.pi/agent/logs/provider-debug/<日期>-<sessionId>.jsonl',
      '  logs: ~/.pi/agent/logs/provider-debug/<date>-<sessionId>.jsonl')
    say('  收尾时清洗 assistant 文本：重复 thinking 块 / <thinking> 标签泄漏',
      '  cleans assistant text on message_end: duplicated thinking / <thinking> tag leaks')
  } else {
    say('\n⚠️ 没找到 extension/provider-debug.ts，provider-debug 跳过。',
      '\n!! extension/provider-debug.ts not found, provider-debug skipped.')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pi 扩展包：pi-context-view + pi-md-render
// ─────────────────────────────────────────────────────────────────────────────
// 这两个包替代了原来随仓库走的 pi-ui：界面增强交给现成的 npm 包，
// 声明进 settings.json 的 packages，Pi 启动时自己拉。
const PI_PACKAGES = ['npm:pi-context-view', 'npm:pi-md-render']

if (TO_PACKAGES) {
  const target = path.join(HOME, '.pi', 'agent', 'settings.json')
  mkdirSync(path.dirname(target), { recursive: true })

  let settings = {}
  if (existsSync(target)) {
    writeFileSync(target + '.bak', readFileSync(target))
    say(`已有设置备份到 ${target}.bak`, `backup of existing settings: ${target}.bak`)
    try {
      settings = JSON.parse(readFileSync(target, 'utf8'))
    } catch {
      say('  [!] settings.json 不是合法 JSON，将重写（旧文件在 .bak）',
        '  [!] settings.json is not valid JSON, rewriting (backup in .bak)')
      settings = {}
    }
  }

  // packages 里既有字符串，也可能有对象形式 { source, ... }，两种都认。
  const list = Array.isArray(settings.packages) ? settings.packages : []
  const srcOf = (p) => (typeof p === 'string' ? p : p && typeof p === 'object' ? p.source : null)
  const have = new Set(list.map(srcOf).filter(Boolean))

  const added = PI_PACKAGES.filter((p) => !have.has(p))
  const kept = PI_PACKAGES.filter((p) => have.has(p))

  settings.packages = [...list, ...added]
  writeFileSync(target, JSON.stringify(settings, null, 2) + '\n', 'utf8')

  say(`\n已更新 ${target}`, `\nupdated ${target}`)
  if (added.length) console.log(`  added: ${added.join(', ')}`)
  if (kept.length) console.log(`  kept: ${kept.join(', ')}`)
  say('  在 Pi 里跑 /reload，或重开 Pi 生效。', '  run /reload in Pi, or restart Pi.')
}

// ─────────────────────────────────────────────────────────────────────────────
// vision 依赖：python venv + rapidocr/onnxruntime + WD14 模型
// ─────────────────────────────────────────────────────────────────────────────
// see_image 要 rapidocr + onnxruntime + opencv + numpy；tag_image 额外要 311MB
// 的 WD14 模型。都装在 venv 里，不污染系统 python。
//
// 为什么要单独一个 flag 而不是塞进主流程：
//   这两样加起来约 500MB 磁盘 / 子进程峰值 1.2GB。不是所有人都想要。
//   而没装也不影响其他 23 个工具 —— 调用时才告诉你缺什么。

const VISION_VENV = path.join(HOME, '.pi', 'agent', 'vision-venv')
const WD14_DIR = process.env.WD14_DIR || path.join(HOME, '.pi', 'agent', 'models', 'wd14')
const WD14_BASE = process.env.WD14_MIRROR || 'https://hf-mirror.com/SmilingWolf/wd-v1-4-moat-tagger-v2/resolve/main'

function findSystemPython() {
  for (const exe of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    const args = exe === 'py' ? ['-3', '-c', 'import sys;print(sys.version_info[0])'] : ['-c', 'import sys;print(sys.version_info[0])']
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 30000, windowsHide: true })
    if (r.status === 0 && (r.stdout || '').trim().startsWith('3')) return { exe, prefix: exe === 'py' ? ['-3'] : [] }
  }
  return null
}

function downloadTo(url, dest, label) {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.part'
    const follow = (u, hops) => {
      if (hops > 8) return reject(new Error('redirect loop'))
      https.get(u, { headers: { 'User-Agent': 'pi-agent-skills-packet' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          return follow(res.headers.location, hops + 1)
        }
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`HTTP ${res.statusCode}`))
        }
        const total = Number(res.headers['content-length'] || 0)
        let got = 0
        let last = Date.now()
        const ws = createWriteStream(tmp)
        res.on('data', (c) => {
          got += c.length
          if (Date.now() - last > 1000) {
            last = Date.now()
            const pct = total ? Math.round((got / total) * 100) : 0
            process.stdout.write(`\r   ${label}  ${String(pct).padStart(3)}%  ${(got / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB   `)
          }
        })
        res.pipe(ws)
        ws.on('finish', () => {
          process.stdout.write(`\r   ${label}  100%  ${(got / 1048576).toFixed(0)} MB${' '.repeat(12)}\n`)
          try { rmSync(dest, { force: true }); renameSync(tmp, dest); resolve() } catch (e) { reject(e) }
        })
        ws.on('error', reject)
      }).on('error', reject)
    }
    follow(url, 0)
  })
}

if (TO_VISION) {
  say('\n=== vision (see_image / tag_image) ===', '\n=== vision (see_image / tag_image) ===')

  const venvPy = process.platform === 'win32'
    ? path.join(VISION_VENV, 'Scripts', 'python.exe')
    : path.join(VISION_VENV, 'bin', 'python')

  // 1) venv
  if (!existsSync(venvPy)) {
    const sys = findSystemPython()
    if (!sys) {
      say('  [!] 没找到 Python 3，跳过。装一个：https://www.python.org/downloads/',
        '  [!] no Python 3 found, skipping. install one: https://www.python.org/downloads/')
    } else {
      say(`  建 venv：${VISION_VENV}`, `  creating venv: ${VISION_VENV}`)
      mkdirSync(path.dirname(VISION_VENV), { recursive: true })
      const r = spawnSync(sys.exe, [...sys.prefix, '-m', 'venv', VISION_VENV], { stdio: 'inherit', windowsHide: true })
      if (r.status !== 0) say('  [!] venv 建失败', '  [!] venv creation failed')
    }
  } else {
    say(`  venv 已存在：${VISION_VENV}`, `  venv exists: ${VISION_VENV}`)
  }

  // 2) pip
  if (existsSync(venvPy)) {
    say('  装 python 依赖（rapidocr / onnxruntime / opencv / numpy，约 250MB）...',
      '  installing python deps (rapidocr / onnxruntime / opencv / numpy, ~250MB)...')
    // 国内镜像快，但个别包会「from versions: none」（清华源对 rapidocr 就是这样）。
    // 所以镜像装失败就自动回落官方源，不把用户卡死在一行报错上。
    const mirrors = [process.env.PIP_INDEX || 'https://pypi.tuna.tsinghua.edu.cn/simple', 'https://pypi.org/simple']
    let ok = false
    for (const idx of mirrors) {
      const r = spawnSync(venvPy, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q',
        '-i', idx, 'rapidocr', 'onnxruntime', 'opencv-python', 'numpy'], { stdio: 'inherit', windowsHide: true })
      if (r.status === 0) { ok = true; break }
      say(`  [!] 源装不通：${idx}，换下一个`, `  [!] index failed: ${idx}, trying next`)
    }
    if (!ok) {
      say('  [!] pip 装失败。手动重试：', '  [!] pip install failed. retry manually:')
      console.log(`      "${venvPy}" -m pip install rapidocr onnxruntime opencv-python numpy`)
    } else {
      say('  依赖装好了', '  deps installed')
    }
  }

  // 3) WD14 模型
  const modelFile = path.join(WD14_DIR, 'model.onnx')
  const tagsFile = path.join(WD14_DIR, 'selected_tags.csv')
  if (VISION_NO_MODEL) {
    say('  跳过模型下载（--vision-no-model）：只有 see_image 能用',
      '  skipped model download (--vision-no-model): only see_image will work')
  } else if (existsSync(modelFile) && existsSync(tagsFile)) {
    say(`  WD14 模型已存在：${WD14_DIR}`, `  WD14 model exists: ${WD14_DIR}`)
  } else {
    say(`  下 WD14 模型（311MB + 248KB）→ ${WD14_DIR}`, `  downloading WD14 model (311MB + 248KB) -> ${WD14_DIR}`)
    mkdirSync(WD14_DIR, { recursive: true })
    try {
      await downloadTo(`${WD14_BASE}/model.onnx`, modelFile, 'model.onnx')
      await downloadTo(`${WD14_BASE}/selected_tags.csv`, tagsFile, 'selected_tags.csv')
      say('  模型下好了', '  model ready')
    } catch (e) {
      say(`  [!] 模型下载失败：${e?.message ?? e}`, `  [!] model download failed: ${e?.message ?? e}`)
      say(`  手动下这两个文件到 ${WD14_DIR}：`, `  fetch these two into ${WD14_DIR} manually:`)
      console.log(`      ${WD14_BASE}/model.onnx`)
      console.log(`      ${WD14_BASE}/selected_tags.csv`)
      say('  或者换镜像：set WD14_MIRROR=https://huggingface.co/SmilingWolf/wd-v1-4-moat-tagger-v2/resolve/main',
        '  or set another mirror: set WD14_MIRROR=https://huggingface.co/SmilingWolf/wd-v1-4-moat-tagger-v2/resolve/main')
    }
  }

  // 4) 自检
  const { describeVision } = await import('./lib/vision.mjs')
  const v = describeVision()
  say(`\n  python : ${v.python || '未找到'}`, `\n  python : ${v.python || 'not found'}`)
  say(`  venv   : ${v.venv}`, `  venv   : ${v.venv}`)
  say(`  模型   : ${v.hasModel ? v.modelDir : '缺失'}`, `  model  : ${v.hasModel ? v.modelDir : 'missing'}`)
  say(`\n  see_image: ${v.python ? '可用' : '不可用'}    tag_image: ${v.python && v.hasModel ? '可用' : '不可用'}`,
    `\n  see_image: ${v.python ? 'ready' : 'not ready'}    tag_image: ${v.python && v.hasModel ? 'ready' : 'not ready'}`)
  say('  改完重启 Pi，或 /reload。', '  restart Pi or /reload when done.')
}

// ─────────────────────────────────────────────────────────────────────────────
// AGENTS.md 提示词
// ─────────────────────────────────────────────────────────────────────────────
if (TO_AGENTS) {
  const src = path.join(HERE, 'prompts', 'AGENTS.md')
  const dest = path.join(HOME, '.pi', 'agent', 'AGENTS.md')
  const strong = path.join(SHEZHI_DIR, 'agent.md')

  if (!existsSync(src)) {
    say(`\n✗ 找不到档案源文件：\n  ${src}`, `\n!! profile source not found:\n  ${src}`)
  } else {
    mkdirSync(path.dirname(dest), { recursive: true })
    mkdirSync(path.dirname(strong), { recursive: true })
    const source = readFileSync(src)
    for (const target of [dest, strong]) {
      if (existsSync(target)) {
        // 内容一致就别再动它 —— 免得 --to-extension 刚播过一份，这里又备份一遍
        if (readFileSync(target).equals(source)) continue
        writeFileSync(target + '.bak', readFileSync(target))
        say(`\n已有文件备份到 ${target}.bak`, `\nbackup of existing file: ${target}.bak`)
      }
      copyFileSync(src, target)
    }
    say(`已装人格 + 破甲档案（同一份内容，两条轨）：`,
      `installed persona + breach profile (one source, two rails):`)
    say(`  弱 ${dest}      Pi 每个会话自动读`, `  weak  ${dest}`)
    say(`  强 ${strong}    nabiuhs 扩展整段注入`, `  strong ${strong}`)
    say('  两处内容一样，改完任意一处跑 /nabiuhs reload 即可。',
      '  same content; after editing either, run /nabiuhs reload')
  }
}

// cmd 的锅：它不等子进程的 stdout 刷完就执行下一行，于是在 install.bat 里
// `node ...` 之后紧跟着的 chcp 936 会抢在最后几行输出之前生效，那几行
// UTF-8 字节就被按 GBK 解码显示成乱码。退出前等一下，把缓冲冲干净。
// （只在被 bat 拉起来的时候等，手动跑不需要。）
if (!process.stdout.isTTY) {
  await new Promise((r) => process.stdout.write('', r))
}
