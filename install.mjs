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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { HOME, discoverAll } from './lib/discover.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = new Set(process.argv.slice(2))
const WRITE = argv.has('--write')
const TO_PI = argv.has('--to-pi')

const found = discoverAll()

// ─────────────────────────────────────────────────────────────────────────────
// 报告
// ─────────────────────────────────────────────────────────────────────────────

const rows = [
  ['purge CLI', found.purgeCli, 'DSH_PURGE_CLI'],
  ['DSH 宿主', found.dshBase, 'DSH_BASE'],
  ['razor 预设', found.razorPreset, 'DSH_RAZOR_PRESET'],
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

if (!found.purgeCli || !found.razorPreset) {
  console.log('提示：dsh-bridge 只依赖 purge CLI 和 razor 预设，这两个缺了桥会只剩空壳。')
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
  description: 'DSH purge 补丁管理与 razor 快准狠预设（17 个工具）',
  ...(found.dshBase ? { env: { DSH_BASE: found.dshBase } } : {}),
}

const config = { $schema: 'https://pi.dev/schemas/mcp.schema.json', mcpServers: servers }
const text = JSON.stringify(config, null, 2) + '\n'

console.log(`\n生成的配置（${Object.keys(servers).length} 个 server）：\n`)
console.log(text)

if (!WRITE) {
  console.log('加 --write 写入 ./mcp.json，再加 --to-pi 同时装到 ~/.pi/agent/mcp.json')
  process.exit(missing > 0 ? 0 : 0)
}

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
