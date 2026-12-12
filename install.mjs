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

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = new Set(process.argv.slice(2))
const WRITE = argv.has('--write')
const TO_PI = argv.has('--to-pi')
const TO_EXT = argv.has('--to-extension') || argv.has('--to-ext')

const found = discoverAll()

// ─────────────────────────────────────────────────────────────────────────────
// 报告
// ─────────────────────────────────────────────────────────────────────────────

const rows = [
  ['razor 预设', found.razorPreset, 'DSH_RAZOR_PRESET'],
  ['prompt-zh 插件', found.promptZhPlugin, 'DSH_PROMPT_ZH'],
  ['freesearch MCP', found.freeSearchServer, 'DSH_FREESEARCH_MCP'],
  ['bili MCP', found.bili?.script ?? null, 'DSH_BILI_MCP'],
  ['bili Python', found.bili?.python ?? null, 'DSH_BILI_PYTHON'],
]

console.log('探测结果：\n')
let missing = 0
for (const [label, value, envVar] of rows) {
  if (value) {
    console.log(`  ✓ ${label.padEnd(15)} ${value}`)
  } else {
    missing++
    console.log(`  ✗ ${label.padEnd(15)} <未找到>  可设环境变量 ${envVar} 指过去`)
  }
}
console.log('')

if (!found.razorPreset) {
  console.log('提示：dsh-bridge 本体只依赖 razor 预设，缺了桥会只剩空壳。')
}
if (!found.promptZhPlugin) {
  console.log('提示：没找到 dsh-prompt-zh 插件，中文规则会用仓库内置副本（可能比插件旧）。')
}
if (!found.freeSearchServer || !found.bili) {
  console.log('提示：freesearch / bili 缺了不影响 dsh-bridge 本体，只是少那两组工具。')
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
    description: '免费多引擎网页搜索与网页正文抓取（2 个工具：web_search / web_fetch）',
  }
}

if (found.bili) {
  servers.bili = {
    command: found.bili.python,
    args: [found.bili.script],
    cwd: found.bili.cwd,
    exposure: 'deferred',
    description: 'B站数据采集与互动（30 个 bili_* 工具：搜索/字幕/评论/弹幕/回复/三连/私信/动态/上传）',
  }
}

servers['dsh-bridge'] = {
  command: 'node',
  args: [path.join(HERE, 'server.mjs')],
  exposure: 'direct',
  description: 'DSH razor 快准狠预设 + dsh-prompt-zh 中文规则的读取与导出（5 个工具）',
}

const config = { $schema: 'https://pi.dev/schemas/mcp.schema.json', mcpServers: servers }
const text = JSON.stringify(config, null, 2) + '\n'

console.log(`\n生成的配置（${Object.keys(servers).length} 个 server）：\n`)
console.log(text)

if (!WRITE && !TO_EXT) {
  console.log('加 --write 写入 ./mcp.json，再加 --to-pi 同时装到 ~/.pi/agent/mcp.json')
  console.log('加 --to-extension 安装 /bilibili 扩展（扫码登录）到 ~/.pi/agent/extensions/')
  process.exit(0)
}

// ─────────────────────────────────────────────────────────────────────────────
// mcp.json
// ─────────────────────────────────────────────────────────────────────────────

if (WRITE) {
  const out = path.join(HERE, 'mcp.json')
  writeFileSync(out, text, 'utf8')
  console.log(`已写入 ${out}`)

  if (TO_PI) {
    const target = path.join(HOME, '.pi', 'agent', 'mcp.json')
    mkdirSync(path.dirname(target), { recursive: true })
    if (existsSync(target)) {
      const backup = target + '.bak'
      writeFileSync(backup, readFileSync(target))
      console.log(`已有配置备份到 ${backup}`)
    }
    writeFileSync(target, text, 'utf8')
    console.log(`已装到 ${target}`)
    console.log('\n接着跑：pi mcp list')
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
    console.log(`\n✗ 找不到扩展源文件：\n  ${srcTs}\n  ${srcPy}`)
  } else {
    // Pi 的扩展发现规则：一层目录下的 index.ts、或散放的 *.ts。
    // 这里用目录形式，因为 login_helper.py 要跟扩展待在一起。
    const destDir = path.join(HOME, '.pi', 'agent', 'extensions', 'pi-bili')
    mkdirSync(destDir, { recursive: true })
    copyFileSync(srcTs, path.join(destDir, 'index.ts'))
    copyFileSync(srcPy, path.join(destDir, 'login_helper.py'))
    console.log(`\n已安装 Pi 扩展到 ${destDir}`)
    console.log('  index.ts          /bilibili qr | tr | status')
    console.log('  login_helper.py   扫码登录的 Python 帮手')

    if (!found.bili?.python) {
      console.log('\n⚠️ 没探测到 bili 的 Python 环境，登录会失败。')
      console.log('   装好 dsh-bili-subagent 后重跑本脚本，或设 PI_BILI_PYTHON 指过去。')
    }
    console.log('\n在 Pi 里跑 /reload，然后输入 /bilibili qr 试试。')
  }
}
