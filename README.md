# pi-dsh-bridge

把 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）侧的四块能力接到 [Pi](https://github.com/earendil-works/pi) 上的 **MCP 桥**。

Pi 是终端里的 AI Agent，插件体系是自家的 TypeScript 工厂模块；DSH 跑在 [cordis](https://github.com/cordisjs/core) 上，插件是 `dsh.bundle.patch` 注入。两套框架没有交集，插件包互相装不上。**MCP 是两边唯一都讲的语言**，所以走桥。

四块能力，合计 **49 个工具**：

| 能力 | 来源 | 接入方式 | 工具数 |
|---|---|---|---|
| **freesearch** | `dsh-free-search` | 官方自带 `bin/mcp.js`，Pi 直连 | 2 |
| **bilibili** | `dsh-bili-subagent` | 官方自带 Python MCP `bili-duty/mcp_server.py`，Pi 直连 | 30 |
| **purge** | `dsh-purge-community` | **本仓库 `server.mjs`** 包 CLI | 15 |
| **razor（快准狠预设）** | `dsh-preset-razor` | **本仓库 `server.mjs`** 读 persona 块 | 2 |

---

## 为什么只写一半

freesearch 和 bili 不用写桥 —— 这两个 DSH 插件把 MCP server 一起发出来了：

```
dsh-free-search/package.json
  "bin": { "dsh-free-search-mcp": "./bin/mcp.js" }
  → 包描述里明写 "plus a standalone stdio MCP server"

~/.dsh/bili-duty/mcp_server.py           (63 KB, FastMCP + bilibili_api)
  → dsh-bili-subagent 只负责在 DSH 里把它当子进程拉起来
```

再给它们包一层转发，只会多一个故障点。

purge 和 razor 才需要写东西：

- **purge** 的全部价值都在 CLI 里（锚点定位、备份、回滚、审计、88 条补丁的启用状态），是一套跑了几百个测试的东西。桥只做 **参数翻译 → 执行 → 结果透传**，不解析再序列化，避免把它的字段名改坏。
- **razor** 不是插件，是一份 `cordis.patch.yml` 里的 **agent preset 定义**（persona 的 `prefix` / `suffix` 两个块）。Pi 那边对应的概念是 system prompt / prompt template，所以桥把它抽出来，既能读也能落盘。

---

## 安装与使用

### 前置条件

| 项 | 要求 | 检查方式 |
|---|---|---|
| Node.js | ≥ 22 | `node --version` |
| Pi | 已安装 | `pi --version` |
| DSH 插件 | 至少装了你要用的那几个 | 见下方"探测" |

本仓库**零依赖**，不需要 `npm install`。

### 第 1 步：克隆

```bash
git clone https://github.com/WeiXiangde1145/pi-dsh-bridge.git
cd pi-dsh-bridge
```

### 第 2 步：探测本机情况

```bash
node install.mjs
```

它会去找六样东西，并告诉你哪些找到了、哪些缺：

```
探测结果：

  ✓ purge CLI       ~/.dsh/profiles/desktop/node_modules/dsh-purge-community/bin/community.js
  ✓ DSH 宿主         ~/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh
  ✓ razor 预设       ~/.dsh/profiles/desktop/node_modules/dsh-preset-razor/cordis.patch.yml
  ✓ freesearch MCP  ~/.dsh/profiles/desktop/node_modules/dsh-free-search/bin/mcp.js
  ✓ bili MCP        ~/.dsh/bili-duty/mcp_server.py
  ✓ bili Python     ~/.dsh/bili-duty/.venv/Scripts/python.exe
```

有 `✗` 的，用对应环境变量指过去再跑一次：

| 缺什么 | 环境变量 |
|---|---|
| purge CLI | `DSH_PURGE_CLI` |
| DSH 宿主目录 | `DSH_BASE` |
| razor 预设 | `DSH_RAZOR_PRESET` |
| freesearch server | `DSH_FREESEARCH_MCP` |
| bili server | `DSH_BILI_MCP` |
| bili 的 python | `DSH_BILI_PYTHON` |

> **`DSH_BASE` 是唯一不能将就的**。不给它，purge 会退化成 `level: no-host`，"能不能应用补丁""哪个版本"全部判断失效。`install.mjs` 探到之后会自动写进配置的 `env`，不用你手动加。

### 第 3 步：生成配置并装进 Pi

```bash
node install.mjs --write --to-pi
```

- `--write` 生成 `./mcp.json`
- `--to-pi` 同时装到 `~/.pi/agent/mcp.json`（已有配置会先备份成 `.bak`）

只想要其中一部分能力？跑完 `--write` 后自己删掉 `mcp.json` 里对应的 server 块，再手动拷：

```bash
cp ./mcp.json ~/.pi/agent/mcp.json
```

### 第 4 步：验证

```bash
pi mcp list
```

应该看到三个 server 都连上，工具数为 `2 / 30 / 17`。

进 Pi 后用 `/mcp` 看每个 server 的状态、工具清单、exposure，也能单独启停。

### 第 5 步：开始用

**freesearch**（`exposure: direct`，模型直接看得见）：

```
搜一下 pi coding agent 最近的 issue
```
→ `web_search` / `web_fetch`

**dsh-bridge — purge**（`exposure: direct`）：

```
看看 DSH 现在的补丁状态
```
→ `purge_status` → 返回 `level: qualified`、`host_version`、备份列表

```
逐层自检一下，哪一层不是 ok
```
→ `purge_selfcheck` → `host 22/22, runtime 1/1, layout 1/1, patch applied 74/74`

```
DSH 升级后补丁打不上了，诊断一下
```
→ `purge_diagnose` → 给出漂移的文件、行号与候选落点

**dsh-bridge — razor**（`exposure: direct`）：

```
把快准狠预设写成 AGENTS.md
```
→ `razor_export` → 落到 `~/.pi/agent/AGENTS.md`，Pi 每个会话自动读

想先看看内容，用 `razor_read`（`part` 可选 `both` / `prefix` / `suffix`）。

**bilibili**（`exposure: deferred`，模型先 `tool_search` 再调）：

```
找几条最近关于 Rust 的视频，读一下字幕，挑值得的告诉我
```
→ `tool_search` 找到 `bili_search` → `bili_subtitle`

---

## 工具清单

### freesearch（2）

| 工具 | 说明 |
|---|---|
| `web_search` | 多引擎网页搜索，返回标题 / URL / 摘要 |
| `web_fetch` | 抓单个 HTTPS 页面正文，URL 必须解析到公网地址 |

### bilibili（30，`deferred`）

`bili_search` `bili_subtitle` `bili_comments` `bili_danmaku` `bili_video_info` `bili_reply` `bili_triple` `bili_login` `bili_login_check` `bili_check_credential` `bili_crawl` `bili_send_dynamic` `bili_send_opus` `bili_send_message` `bili_unread_messages` `bili_dm_recent` `bili_dm_sessions` `bili_received_replies` `bili_received_at_and_likes` `bili_hot_videos` `bili_hot_buzzwords` `bili_weekly_hot` `bili_rank` `bili_user_info` `bili_user_videos` `bili_favorite_lists` `bili_favorite_content` `bili_video_zones` `bili_upload_video` `bili_upload_video_multi`

> 30 个工具全声明给模型会吃掉大量 context，所以设 `deferred`：模型先用 `tool_search` 找到再调。想直接看见就改成 `direct`。
>
> 首次连接约 **4 秒**（`import bilibili_api` 的代价），Pi 默认 60 s 超时够用，但别把 `timeout` 配到 5 s 以下。

### dsh-bridge — purge（15）

| 工具 | 对应 CLI |
|---|---|
| `purge_status` | `status` |
| `purge_host_status` | `host-status` |
| `purge_selfcheck` | `selfcheck --json` |
| `purge_diagnose` | `diagnose` |
| `purge_audit` | `audit --limit n` |
| `purge_boost` | `boost on\|off` |
| `purge_rewind` | `rewind on\|off` |
| `purge_patches` | `patches list\|enable\|disable` |
| `purge_probe` | `probe [new]` |
| `purge_preset` | `preset status\|install` |
| `purge_backup` | `backup [prune\|usage]` |
| `purge_rollback` | `rollback <id>` |
| `purge_apply` | `apply` |
| `purge_revert` | `revert` |
| `purge_migrate` | `migrate <tgz>` |

### dsh-bridge — razor（2）

| 工具 | 说明 |
|---|---|
| `razor_read` | 读 persona 的 `prefix` / `suffix` 原文 |
| `razor_export` | 写成目标 agent 能吃的文件。`out` 默认 `~/.pi/agent/AGENTS.md`，`mode` = `overwrite` / `append` / `prompt` |

---

## 自测

不装 Pi 也能验证桥本身：

```bash
node probe/selftest.mjs   # initialize + tools/list + 三个只读工具
node probe/probe.mjs      # 只测 freesearch / bili 两个原生 server
```

实测输出：

```
dsh-bridge ready | purge=... | dshBase=... | razor=... | freesearch=... | bili=...
serverInfo: {"name":"dsh-bridge","version":"1.0.0"}
tools: 17
purge_status    → level: qualified
purge_selfcheck → host 22/22, runtime 1/1, layout 1/1, patch applied 74/74 (all 88, na 9, disabled 2)
```

---

## 排错

**`pi mcp list` 里 dsh-bridge 连不上**

看 stderr 那行自检。任一项 `MISSING` 就是路径没探到，用对应环境变量指过去。

**purge 一直报 `level: no-host`**

`DSH_BASE` 没设。用 `install.mjs --write --to-pi` 重新生成，它会把 `DSH_BASE` 写进 `env`。

**bili 连接超时**

别把 `timeout` 配到 5 s 以下。首次要 4 秒左右。还不行就用 `node probe/probe.mjs` 单独测，看它报什么。

**bili 报 ImportError**

`mcp_server.py` 必须用 `bili-duty/.venv` 里那个解释器跑，系统 python 没装 `bilibili_api`。

**修改配置后不生效**

Pi 里跑 `/reload`，或者直接重开。

---

## 协议实现

桥**不用** `@modelcontextprotocol/sdk`，裸写 JSON-RPC。理由：

- 零依赖 → `node server.mjs` 直接跑，不用 `npm install`
- 只用到 `initialize` / `tools/list` / `tools/call` 三个方法
- 不会因为 SDK 版本漂移突然起不来

细节：

- stdio 上**一行一个 JSON-RPC 消息**，stdout 只准出现 JSON，诊断一律走 stderr
- `notifications/initialized` 是通知，**不回包**（回了会被严格客户端判成协议错误）
- 工具调用串行入队，避免 purge 的备份/写入操作并发打架
- `purge` 单次执行超时 180 s（`apply` / `migrate` 会慢慢跑）

---

## 已知边界

- **不支持 legacy SSE**：Pi 只认 stdio 和 Streamable HTTP。本仓库接的几个本来就是 stdio，无影响
- **`purge_apply` / `purge_revert` 会改 DSH 宿主文件**：CLI 写入前自动备份，仍建议先跑一次 `purge_backup`
- **razor 只是提示词**：它不会给 Pi 带来 DSH 那套工具（`todo_write`、`pwsh` 等），工具得靠 MCP 另外接
- **只测过 Windows**：路径发现里带了 Linux/macOS 的候选，但没实机验证

---

## License

MIT
