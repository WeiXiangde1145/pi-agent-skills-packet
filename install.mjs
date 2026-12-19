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
 *   node install.mjs --write --to-pi    写入 ./mcp.json 并装到 ~/.pi/agent/mcp.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { HOME, discoverAll } from './lib/discover.mjs'
import { loadCua } from './lib/cua.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = new Set(process.argv.slice(2))
const WRITE = argv.has('--write')
const TO_PI = argv.has('--to-pi')
const TO_EXT = argv.has('--to-extension') || argv.has('--to-ext')
// 装 Pi 扩展包（pi-context-view / pi-md-render）到 ~/.pi/agent/settings.json 的 packages
const TO_PACKAGES = argv.has('--to-packages') || argv.has('--to-pkg')
// 把仓库 prompts/AGENTS.md 复制到 ~/.pi/agent/AGENTS.md
const TO_AGENTS = argv.has('--to-agents') || argv.has('--to-agents-md')
// 只装扩展时别把探测和配置再打一遍 —— install.bat 已经打过一次了
const ONLY_EXT = (TO_EXT || TO_PACKAGES || TO_AGENTS) && !WRITE && !TO_PI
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

const found = discoverAll()

// ─────────────────────────────────────────────────────────────────────────────
// 报告
// ─────────────────────────────────────────────────────────────────────────────

// [中文标签, 英文标签, 值, 环境变量]
const rows = [
  ['razor 预设', 'razor preset', found.razorPreset, 'DSH_RAZOR_PRESET'],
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

if (!found.razorPreset) {
  say('提示：dsh-bridge 本体只依赖 razor 预设，缺了桥会只剩空壳。',
    'note: bridge needs the razor preset; without it only a shell is left.')
}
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
  args: [path.join(HERE, 'server.mjs')],
  exposure: 'direct',
  description: desc(
    'DSH razor 快准狠预设 + dsh-prompt-zh 中文规则 + cua 桌面操作 + firecrawl 网页抓取 + 内置下载引擎（12 个基础工具；cua 可用时再 +11，firecrawl 配 key 再 +2）',
    'DSH razor persona + prompt-zh rules + cua desktop control + firecrawl web scraping + built-in download engine (12 base tools; +11 when cua ready, +2 more with a firecrawl key)'
  ),
}

const config = { $schema: 'https://pi.dev/schemas/mcp.schema.json', mcpServers: servers }
const text = JSON.stringify(config, null, 2) + '\n'

if (!ONLY_EXT) {
  say(`\n生成的配置（${Object.keys(servers).length} 个 server）：\n`,
    `\nconfig (${Object.keys(servers).length} servers):\n`)
  say(text)
}

if (!WRITE && !TO_EXT && !TO_PACKAGES && !TO_AGENTS) {
  say('加 --write 写入 ./mcp.json，再加 --to-pi 同时装到 ~/.pi/agent/mcp.json',
    'add --write to write ./mcp.json, add --to-pi to also install to ~/.pi/agent/mcp.json')
  say('加 --to-extension 安装 /bilibili 扩展（扫码登录）到 ~/.pi/agent/extensions/',
    'add --to-extension to install the /bilibili extension to ~/.pi/agent/extensions/')
  say('加 --to-packages 把 pi-context-view / pi-md-render 装进 ~/.pi/agent/settings.json 的 packages',
    'add --to-packages to install pi-context-view / pi-md-render into settings.json packages')
  say('加 --to-agents 把 prompts/AGENTS.md 复制到 ~/.pi/agent/AGENTS.md',
    'add --to-agents to copy prompts/AGENTS.md to ~/.pi/agent/AGENTS.md')
  process.exit(0)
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
// AGENTS.md 提示词
// ─────────────────────────────────────────────────────────────────────────────
if (TO_AGENTS) {
  const src = path.join(HERE, 'prompts', 'AGENTS.md')
  const dest = path.join(HOME, '.pi', 'agent', 'AGENTS.md')

  if (!existsSync(src)) {
    say(`\n✗ 找不到提示词源文件：\n  ${src}`, `\n!! prompt source not found:\n  ${src}`)
  } else {
    mkdirSync(path.dirname(dest), { recursive: true })
    if (existsSync(dest)) {
      writeFileSync(dest + '.bak', readFileSync(dest))
      say(`\n已有 AGENTS.md 备份到 ${dest}.bak`, `\nbackup of existing AGENTS.md: ${dest}.bak`)
    }
    copyFileSync(src, dest)
    say(`已复制提示词到 ${dest}`, `copied prompt to ${dest}`)
    say('  Pi 每个会话自动读它。', '  Pi reads it automatically every session.')
  }
}

// cmd 的锅：它不等子进程的 stdout 刷完就执行下一行，于是在 install.bat 里
// `node ...` 之后紧跟着的 chcp 936 会抢在最后几行输出之前生效，那几行
// UTF-8 字节就被按 GBK 解码显示成乱码。退出前等一下，把缓冲冲干净。
// （只在被 bat 拉起来的时候等，手动跑不需要。）
if (!process.stdout.isTTY) {
  await new Promise((r) => process.stdout.write('', r))
}
