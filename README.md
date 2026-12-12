# pi-dsh-bridge

把 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）侧的几块能力接到 [Pi](https://github.com/earendil-works/pi) 上的 **MCP 桥**。

Pi 是终端里的 AI Agent，插件体系是自家的 TypeScript 工厂模块；DSH 跑在 [cordis](https://github.com/cordisjs/core) 上，插件是 `dsh.bundle.patch` 注入。两套框架没有交集，插件包互相装不上。**MCP 是两边唯一都讲的语言**，所以走桥。

四块能力，合计 **37 个工具**：

| 能力 | 来源 | 接入方式 | 工具数 |
|---|---|---|---|
| **freesearch** | `dsh-free-search` | 官方自带 `bin/mcp.js`，Pi 直连 | 2 |
| **bilibili** | `dsh-bili-subagent` | 官方自带 Python MCP `bili-duty/mcp_server.py`，Pi 直连 | 30 |
| **razor（快准狠预设）** | `dsh-preset-razor` | **本仓库 `server.mjs`** 读 persona 块 | 2 |
| **promptzh（中文思考规则）** | `dsh-prompt-zh` | **本仓库 `server.mjs`** 读规则常量 | 3 |

---

## 为什么只写一小段

freesearch 和 bili 不用写桥 —— 这两个 DSH 插件把 MCP server 一起发出来了：

```
dsh-free-search/package.json
  "bin": { "dsh-free-search-mcp": "./bin/mcp.js" }
  → 包描述里明写 "plus a standalone stdio MCP server"

~/.dsh/bili-duty/mcp_server.py           (63 KB, FastMCP + bilibili_api)
  → dsh-bili-subagent 只负责在 DSH 里把它当子进程拉起来
```

再给它们包一层转发，只会多一个故障点。

只有 razor 和 promptzh 需要写东西：

**razor** 不是插件，是一份 `cordis.patch.yml` 里的 **agent preset 定义**（persona 的 `prefix` / `suffix` 两个块）。Pi 那边对应的概念是 system prompt / prompt template，所以桥把它抽出来，既能读也能落盘。

**promptzh** 是 `dsh-prompt-zh` 里那套中文规则（语言锁、尾段三节规范、英文洗刷锚点）。这里有个边界要说清楚：

> 那个插件真正干的事，是拦截宿主的 `system-prompt/assemble` 钩子去**改写 DSH 自己的系统提示词**。那是进程内的 Cordis 行为，MCP 协议层做不到 —— MCP 只能给模型递工具，改不了客户端的提示词。
>
> 所以桥搬的是**可移植的那部分**：规则文本本身。`promptzh_export` 把它写成 Pi 的 `AGENTS.md`，Pi 每个会话自动读，效果等价。规则常量内置了一份副本（因为 Pi 可能跑在没装该插件的机器上），本机装了插件时优先读插件的，并标出哪些常量和内置副本不一致。

> **关于 purge（已移除）**
>
> 早期版本还接了 `dsh-purge-community` 的补丁管理 CLI（15 个工具）。后来发现这条路走不通：purge 的补丁是按**锚点定位 + 行号落点**打到 DSH 宿主源码上的，绑死在 DSH 的源码结构里。Pi 是另一个进程、另一套打包产物，从 Pi 调 `purge_apply` 改的仍是 DSH，Pi 自身一点变化都没有 —— 对 Pi 而言那 15 个工具毫无收益。所以整段删掉了，包括 `DSH_BASE` / `DSH_PURGE_CLI` 的探测。
>
> 绑死锚点的补丁，本质上不可移植。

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

它会去找四样东西，并告诉你哪些找到了、哪些缺：

```
探测结果：

  ✓ razor 预设       ~/.dsh/profiles/web/node_modules/dsh-preset-razor/cordis.patch.yml
  ✓ freesearch MCP  ~/.dsh/profiles/web/node_modules/dsh-free-search/bin/mcp.js
  ✓ bili MCP        ~/.dsh/bili-duty/mcp_server.py
  ✓ bili Python     ~/.dsh/bili-duty/.venv/bin/python
```

有 `✗` 的，用对应环境变量指过去再跑一次：

| 缺什么 | 环境变量 |
|---|---|
| razor 预设 | `DSH_RAZOR_PRESET` |
| freesearch server | `DSH_FREESEARCH_MCP` |
| bili server | `DSH_BILI_MCP` |
| bili 的 python | `DSH_BILI_PYTHON` |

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

应该看到三个 server 都连上，工具数为 `2 / 30 / 5`。

进 Pi 后用 `/mcp` 看每个 server 的状态、工具清单、exposure，也能单独启停。

### 第 5 步：开始用

**freesearch**（`exposure: direct`，模型直接看得见）：

```
搜一下 pi coding agent 最近的 issue
```
→ `web_search` / `web_fetch`

**dsh-bridge — razor**（`exposure: direct`）：

```
把快准狠预设写成 AGENTS.md
```
→ `razor_export` → 落到 `~/.pi/agent/AGENTS.md`，Pi 每个会话自动读

想先看看内容，用 `razor_read`（`part` 可选 `both` / `prefix` / `suffix`）。

**dsh-bridge — promptzh**（`exposure: direct`）：

```
把中文思考规则写进 AGENTS.md
```
→ `promptzh_export` → 身份行 + 语言锁 + 尾段三节规范，落到 `~/.pi/agent/AGENTS.md`

只想约束代码任务、别管闲聊：

```
只导出 coding 那套中文规则
```
→ `promptzh_export` 带 `scene: "coding"`

拿不准会写成什么样，先 `promptzh_compose` 预览，满意再落盘。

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

### dsh-bridge — promptzh（3）

| 工具 | 说明 |
|---|---|
| `promptzh_read` | 读语言锁 / 尾段三节规范 / 英文洗刷锚点 / 短版提醒 / 身份行 |
| `promptzh_export` | 按场景组合后写盘。`scene` = `full` / `coding` / `chat` / `minimal`，`out` 默认 `~/.pi/agent/AGENTS.md`，`mode` = `overwrite` / `append` / `prompt` |
| `promptzh_compose` | 只预览组合结果，不写盘 |

### dsh-bridge — razor（2）

| 工具 | 说明 |
|---|---|
| `razor_read` | 读 persona 的 `prefix` / `suffix` 原文 |
| `razor_export` | 写成目标 agent 能吃的文件。`out` 默认 `~/.pi/agent/AGENTS.md`，`mode` = `overwrite` / `append` / `prompt` |

---

## 自测

不装 Pi 也能验证桥本身：

```bash
node probe/selftest.mjs   # initialize + tools/list + razor_read
node probe/probe.mjs      # 只测 freesearch / bili 两个原生 server
```

实测输出：

```
dsh-bridge ready | razor=... | freesearch=... | bili=...
serverInfo: {"name":"dsh-bridge","version":"1.1.0"}
tools: 5
razor_read      → ===== suffix ===== ...
```

---

## 排错

**`pi mcp list` 里 dsh-bridge 连不上**

看 stderr 那行自检。任一项 `MISSING` 就是路径没探到，用对应环境变量指过去。

**razor 读出空白**

`cordis.patch.yml` 里没找到 persona 的 `prefix` / `suffix`。确认 `DSH_RAZOR_PRESET` 指的就是 `dsh-preset-razor` 那份文件。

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
- 工具调用串行入队，避免写盘操作并发打架

---

## 已知边界

- **不支持 legacy SSE**：Pi 只认 stdio 和 Streamable HTTP。本仓库接的几个本来就是 stdio，无影响
- **razor 只是提示词**：它不会给 Pi 带来 DSH 那套工具（`todo_write`、`pwsh` 等），工具得靠 MCP 另外接
- **razor 的 persona 块靠手写 YAML 解析**：只认 `|-` 块标量，够用但不通用

---

## License

MIT
