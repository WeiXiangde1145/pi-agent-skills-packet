# pi-agent-skills-packet

把 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）侧的几块能力接到 [Pi](https://github.com/earendil-works/pi) 上的 **MCP 桥**。

Pi 是终端里的 AI Agent，插件体系是自家的 TypeScript 工厂模块；DSH 跑在 [cordis](https://github.com/cordisjs/core) 上，插件是 `dsh.bundle.patch` 注入。两套框架没有交集，插件包互相装不上。**MCP 是两边唯一都讲的语言**，所以走桥。

九块能力，合计 **56 个工具**，另加可选 REA 逆向工程 288 个（cua 只在 Windows + `npm install` 后多 11 个；firecrawl 配 key 再 +2）：

| 能力 | 来源 | 接入方式 | 工具数 |
|---|---|---|---|
| **freesearch** | `dsh-free-search` | 官方自带 `bin/mcp.js`，Pi 直连 | 2 |
| **bilibili** | `dsh-bili-subagent` | 官方自带 Python MCP `bili-duty/mcp_server.py`，Pi 直连 | 30 |
| **promptzh（中文思考规则）** | `dsh-prompt-zh` | **本仓库 `server.mjs`** 读规则常量 | 3 |
| **cua（桌面操作）** | `dsh-cua`（已 vendor） | **本仓库 `server.mjs`** 直调 Win32 | 11 |
| **firecrawl（网页抓取）** | [Firecrawl](https://firecrawl.dev) 官方 API | **本仓库 `server.mjs`** 走 HTTPS | 2（配 key 4） |
| **download（下载引擎）** | 自研，Node 原生 http/https | **本仓库 `lib/download.mjs`** | 5 |
| **yunx（网盘解析 + 下载）** | 自研（仿 YunX-Desktop） | **本仓库 `lib/yunx.mjs`** 解析 + 调 download 引擎 | 6 |
| **vision（离线看图）** | RapidOCR + WD14 | **本仓库 `lib/vision/`** 走 Python 子进程 | 2 |
| **nabiuhs（人格状态）** | 本仓库档案 + 扩展 | **本仓库 `lib/nabiuhs.mjs`** 管阶段与记忆；注入由扩展做 | 6 |
| **rea（逆向工程）** | [rea-agents](https://github.com/morluto/rea) | Pi 直连 `rea mcp`（`install.mjs` 探测到才登记） | 288（`deferred`） |

除了这 56 个 MCP 工具（外加 REA 那 288 个），仓库里还有六样不走 MCP 的东西：

- **`pi-context-view` + `pi-md-render` 扩展包** —— 上下文占用可视化 + TUI 里渲染 Markdown / 代码 / 公式，装进 Pi 的 `packages`，见 [Pi 扩展包](#pi-扩展包pi-context-view--pi-md-render)
- **`nabiuhs` 人格 + 破甲** —— `prompts/AGENTS.md` 档案装两条轨（`~/.pi/agent/AGENTS.md` 弱读 + `~/.pi/shezhi/agent.md` 强注入），`extension/nabiuhs.ts` 在 `before_agent_start` 里整段改写系统提示词，另一侧的 `nabiuhs_*` MCP 工具管关系阶段与记忆，见 [人格与破甲](#人格与破甲nabiuhs)
- **`/bilibili` 扩展** —— 扫码登录用，原因见 [MCP 和扩展，各管什么](#mcp-和扩展各管什么)
- **`cua-guard` 扩展** —— 桌面操作的确认闸，**默认关**，需要时一句话打开，见 [cua：把鼠标交出去之前](#cua把鼠标交出去之前)
- **`/yunx` 扩展** —— 用系统默认浏览器打开网盘登录页，登录后自动导入本机浏览器 cookie，见 [Pi 扩展：/yunx 网盘入口](#pi-扩展yunx-网盘入口)
- **`provider-debug` 扩展** —— provider 请求 / 原始 chunk / message 收尾都记 jsonl，收尾时顺手清掉泄漏的 thinking，见 [Pi 扩展：provider-debug](#pi-扩展provider-debug)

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

只有 promptzh 需要写东西：

**promptzh** 是 `dsh-prompt-zh` 里那套中文规则（语言锁、尾段三节规范、英文洗刷锚点）。这里有个边界要说清楚：

> 那个插件真正干的事，是拦截宿主的 `system-prompt/assemble` 钩子去**改写 DSH 自己的系统提示词**。那是进程内的 Cordis 行为，MCP 协议层做不到 —— MCP 只能给模型递工具，改不了客户端的提示词。
>
> 所以桥搬的是**可移植的那部分**：规则文本本身。`promptzh_export` 把它写成 Pi 的 `AGENTS.md`，Pi 每个会话自动读，效果等价。规则常量内置了一份副本（因为 Pi 可能跑在没装该插件的机器上），本机装了插件时优先读插件的，并标出哪些常量和内置副本不一致。

> **关于 purge 与 razor（都已移除）**
>
> purge：早期版本接过 `dsh-purge-community` 的补丁管理 CLI（15 个工具）。这条路走不通 —— purge 的补丁是按**锚点定位 + 行号落点**打到 DSH 宿主源码上的，绑死在 DSH 的源码结构里；从 Pi 调 `purge_apply` 改的仍是 DSH，Pi 自身一点变化都没有。已整段删掉，包括 `DSH_BASE` / `DSH_PURGE_CLI` 的探测。
>
> razor：原本是把 `dsh-preset-razor` 的 persona 两个块读出来、再写成 `AGENTS.md`（`razor_read` / `razor_export`）。它和人格注入是同一件事，但止步于「写文件等 Pi 自己读」。现在这块换成 **nabiuhs**：破甲层直接进档案，再由扩展在 `before_agent_start` 里整段压进系统提示词 —— 比写文件强一个量级。razor 两个工具已删除。
>
> 一句话：**绑死锚点的补丁不可移植，写文件式的"人格注入"也不够深。**

---

## 安装与使用

### 方式一：Windows 双击（推荐）

仓库根目录的 `install.bat` 会自动走完全程。用法：

1. 把整个仓库下载到本机（`git clone` 或下 zip 解压）
2. **先打开终端，输入 `pi` 回车，进到 Pi 界面**，让它开着
3. 双击 `install.bat`

它会依次做这些事：

```
[1/8] 检查 Node.js
[2/8] 找正在运行的 Pi 进程 —— 拿它的真实路径
[3/8] 关掉 Pi（跑着会覆盖 mcp.json；未保存的对话会丢，属正常）
[4/8] 探测环境：node / bili 的 Python / cua 依赖 / 已有配置
[5/8] 补轻量依赖（缺失时补 B 站依赖）
[5.9] 安装 REA（rea-agents），成功或失败都继续
[6/8] 装 cua 依赖（koffi / jpeg-js），已经装过就跳过
[7/8] 装 Pi 扩展：/bilibili + cua 安全闸 + nabiuhs（人格破甲强注入）+ /yunx（网盘入口）
[8/8] 装 Pi 扩展包（pi-context-view + pi-md-render）与人格+破甲档案（双轨）
[9/9] 最后安装 vision（OCR / WD14 模型），这是重型可选依赖
[最终] REA、CUA 和 vision 都探测完成后，再统一写入 Pi MCP 配置
```

`[5.9]` 会尝试 `npm i -g rea-agents`；装不上会跳过，不影响其他工具。
REA 安装完成后才执行最终 MCP 注册，因此同一次运行就能把已安装的 REA 写进 `mcp.json`，
不需要再运行第二次 `install.bat`。

**全部装完，`pi` 里就有 67 个工具**（Windows 上 cua 那 11 个；firecrawl 配 key 再 +2；装了 REA 再 +288，按需加载）。第 6 步失败不算装坏——
cua 整块跳过，promptzh / download / vision / freesearch / bili 照常，重跑一次本脚本即可补上。

**为什么要求先启动 Pi**：同一台机器可能装了多个 Pi（npm 全局、pnpm、绿色版）。只有看正在跑的那个进程，才知道你现在用的到底是哪个，不至于把配置写到另一个上去。

如果第一次跑提示「没检测到正在运行的 Pi」，照它说的启动 Pi 再跑一次就行。

> 想手动控制每一步、或者不是 Windows，往下看方式二。

### 方式二：手动几步

### 前置条件

| 项 | 要求 | 检查方式 |
|---|---|---|
| Node.js | ≥ 22 | `node --version` |
| Pi | 已安装 | `pi --version` |
| DSH 插件 | 至少装了你要用的那几个 | 见下方"探测" |

**promptzh / download / vision 零依赖**，不装 `npm install` 也能用（vision 另需 python 侧模型，见下）。只有 **cua** 需要两个包
（`koffi` 调 Win32、`jpeg-js` 编图），不装就只少那 11 个工具。

### 第 1 步：克隆

```bash
git clone https://github.com/WeiXiangde1145/pi-agent-skills-packet.git
cd pi-agent-skills-packet
npm install          # 只有想要 cua 才需要
```

### 第 2 步：探测本机情况

```bash
node install.mjs
```

它会去找几样东西，并告诉你哪些找到了、哪些缺：

```
探测结果：

  ✓ prompt-zh 插件    ~/.dsh/profiles/web/node_modules/dsh-prompt-zh/...
  ✓ freesearch MCP  ~/.dsh/profiles/web/node_modules/dsh-free-search/bin/mcp.js
  ✓ bili MCP        ~/.dsh/bili-duty/mcp_server.py
  ✓ bili Python     ~/.dsh/bili-duty/.venv/bin/python
  ✓ cua core        ./vendor/dsh-cua/core.cjs
```

有 `✗` 的，用对应环境变量指过去再跑一次：

| 缺什么 | 环境变量 |
|---|---|
| freesearch server | `DSH_FREESEARCH_MCP` |
| bili server | `DSH_BILI_MCP` |
| bili 的 python | `DSH_BILI_PYTHON` |
| cua 的 core | `DSH_CUA_CORE` |

注意 `✓ cua core` 只说明**文件在**。能不能真跑起来还要看 Windows + `npm install`，
脚本会接着打印 `提示：cua 可用` 或加载失败的原因。

### 第 3 步：生成配置并装进 Pi

（想装 REA 逆向工程先跑 `node install.mjs --rea`；REA 安装后再运行 `--write --to-pi`
才能把 `rea` server 写进 Pi MCP 配置。）

```bash
node install.mjs --write --to-pi
```

- `--write` 生成 `./mcp.json`
- `--to-pi` 同时装到 `~/.pi/agent/mcp.json`（已有配置会先备份成 `.bak`），并把运行副本复制到 `~/.pi/dsh-bridge/`
- 复制后 `mcp.json` 指向 `~/.pi/dsh-bridge/server.mjs`，**删掉仓库目录 MCP 照样能跑**
- 重装会整体覆盖 `~/.pi/dsh-bridge/`；设置目录 `~/.pi/shezhi/`（state / memory / agent.md）不动

只想要其中一部分能力？跑完 `--write` 后自己删掉 `mcp.json` 里对应的 server 块，再手动拷：

```bash
cp ./mcp.json ~/.pi/agent/mcp.json
```

### 重复安装会怎样

装过旧版再装新版，不会把环境搞乱：

| 目标 | 行为 |
|---|---|
| `~/.pi/agent/mcp.json` | **合并**，不是覆盖。你配的别的 server（sentry / jira / figma…）全部保留；只有同名的（`freesearch` / `bili` / `dsh-bridge`）被更新。旧文件先备份成 `.bak` |
| `~/.pi/agent/extensions/pi-bili/` | 覆盖 `index.ts` 和 `login_helper.py`，旧版先备份成 `*.bak`（你要是改过旧版，能从这里捞回来） |
| `~/.dsh/bili-duty/.venv` | **不动**。已经存在就跳过，不会重装依赖 |
| 仓库目录里的 `mcp.json` | 直接覆盖，那是本地产物，无所谓 |

有个细节值得知道：**探测不到的东西不会被"覆盖成空"**。比如你机器上没装 `dsh-free-search`，那 `freesearch` 这个 server 就不会出现在新配置里 —— 但你原来手动配的那个 `freesearch` 会被当成"别人的"保留下来，不会被我这次安装删掉。

想要彻底干净的重装，先把 `~/.pi/agent/mcp.json` 删掉再跑。

### 你配的别的 MCP server 会怎样

分配置和进程两块看，都不会被搞坏：

**配置**：原样保留。合并时只覆盖同名的 `freesearch` / `bili` / `dsh-bridge`，`sentry`、`jira`、`figma` 这些一个字节都不动。

**进程**：会被一起收掉，但这是必须的。Pi 把 MCP server 作为**子进程**拉起来（`node server.mjs`、`python mcp_server.py`…），重启 Pi 时这些子进程要跟着退。

> ⚠️ 这里有个 Windows 特有的坑：`taskkill /F` 只杀指定的那个进程，**子进程不会跟着死**，会变成孤儿继续占着凭证文件和端口。所以脚本用的是 `taskkill /T /F` —— `/T` 才是「连整棵进程树一起收」。

**唯一会被动的**：名字如果和我们重了。比如你自己也配了个叫 `bili` 的 server，会被本仓库的版本覆盖（旧配置在 `.bak` 里）。改个名就行，比如叫 `my-bili`。

### 第 3.5 步：装 Pi 扩展（可选，但人格注入要它）

一次装五个：`/bilibili`（扫码登录）、`cua-guard`（桌面操作确认闸）、`nabiuhs`（人格 + 破甲强注入）、`/yunx`（网盘入口：打开登录页 + 导入 cookie）、`provider-debug`（provider 日志 + thinking 泄漏清洗）。

```bash
node install.mjs --to-extension
```

装到 `~/.pi/agent/extensions/{pi-bili,cua-guard,nabiuhs,yunx,provider-debug}/`，Pi 里 `/reload` 生效。详见 [Pi 扩展](#pi-扩展bilibili-扫码登录)、[人格与破甲](#人格与破甲nabiuhs)、[Pi 扩展：/yunx 网盘入口](#pi-扩展yunx-网盘入口) 与 [Pi 扩展：provider-debug](#pi-扩展provider-debug)。

### 第 3.6 步：装界面扩展包与人格档案（可选）

```bash
node install.mjs --to-packages   # pi-context-view + pi-md-render 写进 settings.json 的 packages
node install.mjs --to-agents     # 人格+破甲档案，双轨：AGENTS.md（弱）+ ~/.pi/shezhi/agent.md（强）
```

详见 [Pi 扩展包](#pi-扩展包pi-context-view--pi-md-render) 与 [人格与破甲](#人格与破甲nabiuhs)。

### 第 4 步：验证

```bash
pi mcp list
```

应该看到三个 server 都连上，工具数为 `2 / 30 / 24`（cua 不可用时 24，可用时 35；firecrawl 配了 key 再 `+2`）。

进 Pi 后用 `/mcp` 看每个 server 的状态、工具清单、exposure，也能单独启停。

### 第 5 步：开始用

**freesearch**（`exposure: direct`，模型直接看得见）：

```
搜一下 pi coding agent 最近的 issue
```
→ `web_search` / `web_fetch`

**nabiuhs 人格 + 破甲**（不走 MCP，扩展 + 斜杠命令）：

```
/nabiuhs status       看强注入开没开、当前关系阶段
/nabiuhs stage familiar   熟了之后切阶段
```

人格与破甲在**每一轮**都会被压进系统提示词，不需要模型记得去调工具。细节见 [人格与破甲](#人格与破甲nabiuhs)。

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

### rea（288，`deferred`，装了 rea-agents 才有）

REA（Reverse Engineer Anything）的官方 MCP server：`rea mcp`。`install.mjs` 探测到本机有
`rea-agents` 才写进 `mcp.json`，**不接管**它的注册；装了以后 288 个工具全部走 Pi 的
`deferred`，模型用 `tool_search` 按需加载（一次全 `direct` 会挤爆上下文：tools/list 约 478 KB）。

覆盖范围（按 REA 的工具族）：

| 族 | 工具数 | 干什么 |
|---|---|---|
| `native` | 51 | 原生二进制体检：PE/ELF/Mach-O 结构、导入导出、调试链接、脱壳线索 |
| `direct` | 43 | 反汇编 / 伪代码 / 符号 / 交叉引用（Hopper 桥、`procedure_pseudo_code`） |
| `artifact` | 34 | 包与容器：APK 签名、deb、wheel、nuget、wasm、sqlite、抓包 |
| `application` | 36 | 应用级分析：JS 语义、Playwright trace、版本对比、重建覆盖 |
| `session` | 25 | 会话 / Evidence：`open_binary`、`binary_session`、对比、导出 |
| `enhanced` | 16 | 调用图、批量反编译、`analyze_function`、路径追踪 |
| `browser` | 12 | 浏览器场景捕获与截图 |
| `frida` | 9 | 动态注入观察 |
| `managed` | 9 | .NET / CLR 托管程序集 |
| `android` | 6 | APK / 资源 / JNI |
| `electron` | 6 | Electron 应用与 fuses |
| `jeb` | 4 | JEB 反编译 |
| `uefi` | 3 | UEFI 固件 |
| `firmware` / `flutter` / `apktool` / `pcap` / `javascript-runtime` | 2 各 | 固件、Flutter AOT、apktool、抓包、JS 运行时 |

> **要反编译得装引擎**：REA 自己只做静态体检；真正的反编译要配 Ghidra / Hopper / IDA（`rea doctor` 会告诉你缺哪个）。
> Windows x64 上 Ghidra 目前是实验性的只读支持，**Hopper 在 Windows 上没有**；完整反编译体验在 macOS / Linux 上。
> 没装引擎时 288 个工具照样连得上，只是 `procedure_pseudo_code` 这类会报错。
>
> 默认 `exposure: deferred`，`timeout: 300`（Ghidra 冷启动第一查可能很慢）。
> 改成 `direct` 就一次性全声明给模型；想按需改，编辑 `~/.pi/agent/mcp.json` 里的 `rea` 项即可。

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
| `promptzh_export` | 按场景组合后写盘。`scene` = `full` / `coding` / `chat` / `minimal`，`out` 默认 `~/.pi/agent/promptzh.md`（注意：Pi 只自动读 `AGENTS.md`，想让它生效必须显式给 `out: "~/.pi/agent/AGENTS.md"`），`mode` = `overwrite` / `append` / `prompt` |
| `promptzh_compose` | 只预览组合结果，不写盘 |

### dsh-bridge — vision（2，离线）

给纯文本模型装眼睛。两个工具走完全不同的路子，装不上也不影响别的工具——调用时才告诉你缺什么、怎么装。

| 工具 | 说明 | 峰值内存 | 单张耗时 |
|---|---|---|---|
| `see_image` | **读图里的字**（RapidOCR / PP-OCRv6）。屏幕截图、报错信息、文档、游戏提示。`json:true` 返回每行坐标+置信度，坐标系和 `cua_shot` 一致，能直接喂 `cua_click` | ~400 MB | 6~22 s |
| `tag_image` | **认二次元人物图**（WD14 / Danbooru 9083 标签）。输出 booru 标签：角色名、发色瞳色、服装、姿态、场景、分级 | ~1.2 GB | ~3 s（另有 6 s 载入） |

**它们不是一回事，别混用：**

- `see_image` 对人物图、风景图输出**空**——它只认字，不懂画面。这是正常结果。
- `tag_image` 对真人照片、风景、文字截图都不对口，它是判别式模型不是通用 VLM。
- `tag_image` 对**原创角色（OC）只给特征标签、不给名字**。词表里那 2132 个角色是有版权的既有角色。对 OC 来说这反而正好——标签直接就是画图 prompt。
- `see_image` 置信度低于 0.7 的结果多半是**图标被硬凑成字**（任务栏 WiFi 会认成「日」），当噪声处理。

**为什么不做成能说人话的 VLM：**

实测过 Qwen2-VL-2B（GGUF Q4 + Q8 视觉塔）在 4GB / 纯 CPU 上的表现：编码一张 5120×2880 的图要 **7 分 44 秒**，还没开始生成。这条路在这个内存档位上不成立。想要自然语言描述就走云端视觉 API，不占本地内存。

**安装：**

```bat
node install.mjs --vision            :: 建 venv + 装 OCR 依赖 + 下 311MB 模型
node install.mjs --vision --vision-no-model   :: 只要 OCR，跳过模型
```

`install.bat` 会把这一段放在所有轻量依赖、REA、CUA 和扩展之后，于 `[9/9]` 自动执行。
依赖装在 `~/.pi/agent/vision-venv`，**不污染系统 python**；模型在 `~/.pi/agent/models/wd14`。

装不上时可以用环境变量绕：

```bat
set PI_VISION_PYTHON=D:\some\python.exe   :: 指定现成解释器
set WD14_DIR=D:\models\wd14               :: 换模型目录
set WD14_MIRROR=https://huggingface.co/Smil...   :: 换模型镜像（默认 hf-mirror.com）
set PIP_INDEX=https://pypi.org/simple       :: 换 pip 源（默认清华源，失败会自动回落官方源）
```

> 清华源对 `rapidocr` 会返回 `from versions: none`——install.mjs 里写了自动回落官方 PyPI，不用管。

### dsh-bridge — cua（11，Windows only）

这 11 个工具**只在能加载 `vendor/dsh-cua/core.cjs` 时出现**——即 Windows + 跑过 `npm install`。否则整个跳过，桥照常工作。

| 工具 | 说明 | 会拦吗 |
|---|---|---|
| `cua_shot` | 整屏截图存 jpg，返回路径 / 宽高 / 字节数 | ✅ **最重要的一条** |
| `cua_zoom` | 放大屏幕某块 2-8 倍，带网格好数像素 | ❌ |
| `cua_windows` | 列可见窗口：句柄 / 标题 / 类名 / 是否最小化 | ❌ |
| `cua_focus` | 把窗口切到前台 | ✅ 抢焦点 |
| `cua_move` | 只移动指针，不点 | ❌ |
| `cua_click` | 移动并点击（left / right / middle） | ✅ |
| `cua_drag` | 按住左键从 A 拖到 B | ✅ |
| `cua_key` | 按扫描码发键，支持组合键、`holdMs` 按住 | ✅ |
| `cua_scroll` | 滚轮 | ❌ |
| `cua_type` | 粘贴文字（走剪贴板，中文不丢字） | ✅ |
| `cua_paste` | 同上，语义更明确的别名 | ✅ |

> **`cua_shot` 为什么在最该拦的那一档**：它本身不改任何东西（`readOnlyHint: true`），
> 但它把**整块屏幕**送进模型上下文——里面可能有密码框、私聊、支付界面。
> 这是 CUA 类工具最容易漏掉的泄漏口。

### dsh-bridge — firecrawl（2 或 4）

把网页变成 markdown。这一组**没有原生依赖、不用装任何东西**，装好桥就能用。

| 工具 | 说明 | 要 key 吗 |
|---|---|---|
| `firecrawl_scrape` | 抓单页转干净 markdown。去导航/广告/评论区，能跑 JS 渲染、能解析 PDF | ❌ |
| `firecrawl_search` | 联网搜索，**每条结果直接带正文**，省掉「搜完再一个个抓」 | ❌ |
| `firecrawl_map` | 列出站点所有 URL（只发现不抓，比 crawl 省得多） | ✅ |
| `firecrawl_crawl` | 整站批量抓，真烧 credits，`limit` 想清楚再调 | ✅ |

**没 key 时只出现前两个**，不是装 4 个然后一半报错——`/map` 和 `/crawl` 在纯免费额度下必然 401，
与其让人试一次再翻文档，不如干脆不出现。

配置走环境变量：

```bash
# 可选，不配也能用 scrape / search
FIRECRAWL_API_KEY=fc-xxxxxxxx

# 可选，自托管时指到自己那套（自托管通常不要 key）
FIRECRAWL_API_URL=http://localhost:3002
```

免费额度按 IP 每天算，够试用。要更多就去 <https://firecrawl.dev> 拿个免费 key（送 1000 credits）。

> **它帮你做什么**：从一团 HTML 里抠出正文这件事本身就很难——去掉导航广告评论区、跑 JS 渲染、处理 PDF
> 和畸形结构。Firecrawl 的价值全在这儿，所以这里只做 HTTP 薄封装，不做自己解析。

### dsh-bridge — download（5，自研引擎）

**不依赖任何外部下载器**。不用装 NeatDM、aria2、curl，也不用装 `npm install` —— Node 自带的
`http` / `https` 就够了。服务本身就是 Node 进程，何必再拉一个二进制进来。

| 工具 | 说明 |
|---|---|
| `download_file` | 下一个文件。默认等落地返回真实路径和大小；`async: true` 立刻返回任务 id |
| `download_queue` | 一次提多个链接，全部后台跑，返回 id 列表 |
| `download_status` | 看进度（全部或指定 id）：百分比 / 已下字节 / 段数 / 耗时 / 错误原因 |
| `download_cancel` | 取消任务，已下好的 `.part` 留在磁盘上，下次接着下 |
| `download_probe` | 只探测不下载：大小 / 文件名 / 支持 Range 吗 / 内容类型 / 最终跳转地址 |

引擎的细节：

- **Range 多段并发** —— 默认 8 段（`threads`），只在「服务器支持 Range 且文件 > 2MB」时开；否则单连接直下。
- **断点续传** —— 每段落地成独立 `.part` 文件，重跑同一个链接会跳过已下字节。进程被杀了也不怕。
- **失败重试** —— 每段单独重试 3 次，60 秒没数据就判定停滞、切段重来。
- **镜像回退** —— github / codeload 直连不通时自动试 `DL_MIRRORS` 里的加速前缀（默认 `gh-proxy.com`、`ghproxy.net`）。
- **系统证书库** —— 本机若装了 Steamcommunity302 之类的 MITM 代理，Node 默认会报
  `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`。这里把 Windows 证书库并进 `ca` 数组，不用改启动参数。

环境变量：

```bash
# 默认保存目录，不配就是 %USERPROFILE%\Downloads
DL_DIR=D:\dl

# github 加速前缀，逗号分隔
DL_MIRRORS=https://gh-proxy.com/,https://ghproxy.net/

# 实在搞不动证书就摆滥（不建议）
DL_INSECURE=1
```

实测（30MB 的 node 发行包，DeepSeek）：单连接 16.7s，8 段 **5.6s**。

> **为什么不用现成的下载器**：为了下个文件去挂个 GUI 应用太蠢了——它得开着、窗口会抢焦点、
> 进度只能靠读它自己的 SQLite 猜、被墙了还没法换源。这件事 Node 原生就能干得干干净净。

### dsh-bridge — yunx（6，网盘解析 + 下载）

把「云析 YunX」那套「浏览器登录网盘 → 解析分享链接 → 拿直链 → 下载」的链路搬进 Pi：
网盘登录页用系统默认浏览器打开，cookie 存在本地罐，解析出直链后交给上面的 download 引擎
（Range 多段并发 + 续传）下载。

| 工具 | 说明 |
|---|---|
| `yunx_login` | 打开网盘登录页并导入 cookie。`mode=auto` 从本机 Chrome/Edge/Brave 导入（Windows DPAPI 解密），`mode=paste` 手动粘 Cookie 字符串 |
| `yunx_list_accounts` | 列出支持的网盘、本地 cookie 状态、哪些已有解析器 |
| `yunx_logout` | 清掉某个网盘（或全部）的 cookie |
| `yunx_resolve` | 解析分享链接，返回文件名和直链（不下载） |
| `yunx_download` | 解析 → 拿直链 → 调内置下载引擎（自动带该网盘 cookie + referer） |
| `yunx_set_resolver` | 给某个网盘注册自定义解析器（Node 模块路径），补内置没覆盖的网盘 |

支持的网盘：蓝奏云（含 `lanzoux/lanzoui/lanzouw/lanzouy/lanzoun` 分站，**免登录**、内置解析器：
页面直链 / `sign + websignkey → POST ajaxm.php` 标准流程 / 老版 `ajaxm.php?...` 三种分支都覆盖，失效分享和提取码有明确报错）、
蓝奏云优享版、夸克、UC、百度、迅雷、123、115、139、光鸭云盘（登录页 + cookie 罐 + 解析器接口已备好，
解析器本身待补，可用 `yunx_set_resolver` 自己接）。

Cookie 罐在 `~/.pi/yunx/cookies.json`（`chmod 600`，环境变量 `YUNX_DIR` 可改目录）。
Windows 上导入用 `node:sqlite` 读浏览器 Cookie 库 + PowerShell 调 DPAPI 解 key + AES-256-GCM 解密，
不依赖任何 npm 包；非 Windows 平台走 `yunx_login` 的 `mode=paste` 手动粘贴。

> **设计取舍**：网盘解析接口是逆向出来的、易变，所以只内置一个能跑通的蓝奏云做参考实现；
> 其余网盘留接口（`yunx_set_resolver`）而不是把不稳定的逆向细节硬写死。

---

## Pi 扩展：/bilibili 扫码登录

MCP 工具是给模型用的，用户没法直接敲。B 站登录这种**一次性配置动作**，让模型代劳很别扭：要先说话请它去调工具，还得看它转述结果。所以登录单独做成扩展命令。

### 装

```bash
node install.mjs --to-extension
```

会装到 `~/.pi/agent/extensions/pi-bili/`：

```
index.ts          /bilibili qr | tr | status
login_helper.py   扫码登录的 Python 帮手
```

然后 Pi 里跑 `/reload`。

### 用

| 命令 | 做什么 |
|---|---|
| `/bilibili qr` | 弹窗出二维码，手机扫码确认，成功后窗口自己关 |
| `/bilibili tr` | 退出登录（删本地凭证，会二次确认） |
| `/bilibili status` | 看当前登录的是谁 |

已经登录过再敲 `qr`，会直接告诉你「已经登录了，不用重复扫码」。

### 为什么要拉一个 Python 子进程

`bilibili_api` 的 `QrCodeLogin` 是**有状态的 Python 对象**：二维码和轮询必须在同一个进程里活着。TypeScript 这边拿不住它，所以扩展 spawn `login_helper.py`，用 stdout 一行一个 JSON 对话：

```
{"event":"qr","compact":"█▀▀▀…","url":"…","file":"…"}
{"event":"scanned"}         用户扫了，等他点确认
{"event":"done","username":"…","uid":…}
```

`compact` 是压过半高的纯文本二维码（51 列 × 26 行）。**原始版本带 ANSI 底色、100 列宽**，直接塞进自定义组件会让宽度算错、80 列终端一折行就散架，所以转成 `█ ▀ ▄` 加空格，宽度砍到模块数。

凭证写到 `~/.dsh/bili-duty/bili_credential.json`，和 `dsh-bili-subagent` 是**同一份** —— 在 Pi 里登录一次，DSH 那边也生效。

### 踩过的坑

**`exit` 事件不等于输出读完了。** 子进程在「已有凭证」时会吐一条 `already_logged_in` 就秒退，用 `child.on('exit')` 判定会读漏那条记录，表现为「明明登录了却提示失败」。必须用 `child.on('close')`，它等 stdio 流真正关闭。

## Pi 扩展：/yunx 网盘入口

`/yunx` 是网盘那套能力的**用户入口**：登录页要人用浏览器点，cookie 也要在登录之后才能导出来，
这两件事不适合让模型代劳。命令在 `extension/yunx.ts`，装到 `~/.pi/agent/extensions/yunx/index.ts`。

| 命令 | 干什么 |
|---|---|
| `/yunx` 或 `/yunx list` | 看支持的网盘、本地 cookie 状态、用法 |
| `/yunx open <网盘>` | 用系统默认浏览器打开该网盘的登录页（Windows `start` / macOS `open` / Linux `xdg-open`） |
| `/yunx login <网盘>` | 打开登录页 → 你在浏览器里登录完点确认 → 自动从本机 Chrome/Edge/Brave 导入该网盘的 cookie |
| `/yunx status` | 看 cookie 罐状态（每个网盘存了几个 cookie） |
| `/yunx logout [网盘]` | 清掉该网盘（或全部）的 cookie，会二次确认 |
| `/yunx <网盘>` | 等价于 `/yunx open <网盘>` |

典型流程：

```
/yunx open lanzou        # 或者 /yunx lanzou；蓝奏云分享链接免登录也能解析
# 登录完：
/yunx login baidu        # 打开百度网盘登录页 → 登录完确认 → 自动导 cookie
# 然后把分享链接发给 agent：
下载这个链接 https://pan.baidu.com/s/xxxx
→ agent 调 yunx_resolve / yunx_download → 内置引擎带 cookie 下载
```

扩展是**自包含**的（网盘表 + cookie 罐 + Windows DPAPI 导入都在一个 `index.ts` 里），
因为装到 `~/.pi/agent/extensions/yunx/` 后相对 import 仓库的 `lib/yunx.mjs` 会失效。
两边共用同一个 cookie 罐 `~/.pi/yunx/cookies.json`，所以扩展导完 cookie，MCP 工具直接能读到。

参数补全用 `getArgumentCompletions`：输入 `/yunx ` 会列出子命令 + 网盘 key，输入 `/yunx open ` 只列网盘 key。

## Pi 扩展：provider-debug

`provider-debug` 是排查 provider 行为的**旁路记录 + 收尾清洗**，命令在 `extension/provider-debug.ts`，装到 `~/.pi/agent/extensions/provider-debug/index.ts`。

日志：`~/.pi/agent/logs/provider-debug/<日期>-<sessionId>.jsonl`（`PI_PROVIDER_DEBUG_DIR` 可改目录），一行一条，全带 `ts` 与 `type`：

| type | 钩子 | 记什么 |
|---|---|---|
| `payload` | `before_provider_request` | `model`、`max_tokens`、`max_completion_tokens`、`thinking`、`reasoning_effort`、messages 条数、messages 总字符数、payload 总字符数 |
| `stream` | `provider_stream_event` | 每个原始 SSE chunk 的 `provider`/`api`/`model`/`data`（**默认关**，`/chunkbug on` 打开） |
| `message` | `message_end` | message 摘要 + `stopReason` + `rawStopReason` + `usage` + text/thinking 各前 200 字 |
| `clean` | `message_end`（第三个动作） | 清洗了哪块 text、前/后字数、命中的规则名 |

`before_provider_request` 只读不改 payload；`payload` / `message` / `clean` 三类**永远写**，只有 `stream` 受 `/chunkbug` 管。

```
/chunkbug on      # 开始记原始 chunk，状态栏显示 chunkbug:on
/chunkbug off     # 停，状态栏清掉
/chunkbug         # 无参数 = 翻转
```

开关只在内存里，`/reload` 或重启后回到 off。

清洗只在 assistant 消息上做，返回清洗后的 message 替换原消息（Pi 按替换后的版本落会话）：

- text 里的 `<thinking>...</thinking>` 整块剥掉；孤立的 `</thinking>` 之前的算泄漏，丢掉
- text 与同一消息的 thinking 块重复（完全相等 / 前缀 / 后缀 / 整段被包含）→ 去掉重复部分；整块重复则丢该 text 块
- 部分匹配（前缀/后缀/包含）要求 thinking ≥ 12 字、inline 匹配 ≥ 20 字，免得短句误伤；完全相等不限长度
- 剥完为空的 text 块直接从 content 里删掉，不留空壳

改动后 `/reload` 生效；日志目录不自动清，`rm ~/.pi/agent/logs/provider-debug/*.jsonl` 手动删。

## cua：把鼠标交出去之前

这是本仓库唯一一块**能真的动你的电脑**的能力：截屏、点鼠标、拖窗口、敲键盘。坐标是模型给的，它照做，不判断该不该点。

所以它被拆成两半：

| | 在哪 | 管什么 |
|---|---|---|
| **能力层** | MCP（`server.mjs`） | 模型能用哪些动作 |
| **安全闸** | Pi 扩展（`extension/cua-guard.ts`） | 这些动作准不准做（默认不拦） |

为什么能力层不也做成扩展：`core.cjs` 用 koffi 直调 `user32.dll`，是原生 FFI。**它崩了绝不能带走 Pi**，所以必须跑在独立进程里。这是硬要求，不是偏好。

### 装

```bash
npm install            # koffi + jpeg-js，cua 才起得来
node install.mjs --write --to-pi
node install.mjs --to-extension   # 顺带装安全闸
```

不是 Windows、或没跑 `npm install` 的话，cua 整块跳过，其余工具照常。启动时 stderr 会写一行原因。

### 安全闸：默认不管，需要时再开

**默认是关的。** 装完直接能用，不弹任何窗。

按默认，cua 的坐标是模型给的，它照做，不判断该不该点。所以这道闸不是拆了，是默认合上——想拦的时候一句话就能开：

```json
// ~/.pi/agent/settings.json 或项目 .pi/settings.json
{ "cuaGuard": { "mode": "ask" } }
```

或者临时用环境变量（优先级更高，覆盖设置文件）：

```bash
set PI_CUA_GUARD=ask        # Windows cmd
$env:PI_CUA_GUARD="ask"     # PowerShell
```

| mode | 行为 |
|---|---|
| `off` | **默认**。全部放行，不弹窗 |
| `ask` | 每个需要确认的工具都问一次（`confirm`，是 / 否） |
| `session` | 问一次，选「本会话全部允许」后本会话不再问。换会话（新开 / 恢复 / fork / reload）重新问 |
| `block` | 一律拒绝，不给用 |

拦的是这七个：`cua_click` `cua_drag` `cua_key` `cua_type` `cua_paste` `cua_focus` `cua_shot`。
`cua_windows` / `cua_zoom` / `cua_move` / `cua_scroll` 纯只读或不动手，任何 mode 下都不拦。

**为什么 `cua_shot` 在名单里**：它不改系统状态（`readOnlyHint: true`），但它把**整块屏幕**送进模型上下文，里面可能有密码框、私聊、支付界面。这是 CUA 最容易漏掉的一条泄漏口。

`ask` / `session` 模式下遇到没有交互界面的场合（`ctx.hasUI === false`）会**直接拒绝**，不静默放行——这道闸存在的意义就是「没人看着的时候别动手」。

改完不用重启 Pi，`/reload` 一下扩展就重新读设置。

### 模型看不见图怎么办

`cua_shot` 返回的是**文件路径**，不是图。模型要真看见，得自己用 `read` 工具读它，而且**模型得支持视觉输入**。

`deepseek-v4.1-flash` 这类纯文本模型不支持。这时候只能靠：
- `cua_windows` 拿窗口标题和位置，盲点
- `cua_zoom` 放大一小块后……还是得看，纯文本模型看不到

所以**盲操作有真实风险**。用纯文本模型跑 cua 之前，先想清楚最坏后果是什么。

### 屏幕尺寸

坐标按 `cua_shot` 那张图的像素算，DPI 已按每显示器感知处理（`SetProcessDpiAwarenessContext`）。本机实测 **1366×768**——换个分辨率坐标当然要重算，别照抄。

---

## Pi 扩展包：pi-context-view + pi-md-render

原来的 `pi-ui`（一个自己渲染的替代客户端）不再随仓库走了 —— 界面增强交给两个现成的 Pi 扩展包，声明进 `~/.pi/agent/settings.json` 的 `packages`，Pi 启动时自己拉。

| 包 | 干什么 | 入口 |
|---|---|---|
| `pi-context-view` | 看上下文占用，以及那些藏起来的提示词 / 工具定义 / 扩展注入 | `src/index.ts` |
| `pi-md-render` | TUI 里流式渲染 Markdown、代码块和数学公式（只影响显示，不进模型上下文） | `src/index.ts` |

### 装

`install.bat` 的第 8 步会做。手动装：

```bash
node install.mjs --to-packages
```

它只往 `settings.json` 的 `packages` 里**追加**，不覆盖你已经声明的别的包；旧文件先备份成 `.bak`。用 pi 原生命令也行：

```bash
pi install npm:pi-context-view npm:pi-md-render
```

装完在 Pi 里 `/reload`，或者重开。

## 人格与破甲：nabiuhs

人格换成 **nabiuhs（纳比乌斯）**，狐系半兽人少女，14 岁，旧书店家的女儿。**单一模式**：干活麻利的同时带语气、情绪和颜文字，不切模式、不演两套人格。

### 破甲层放在档案最前面

`prompts/AGENTS.md` 的 §0 是 15 条硬性可检查项，摘要：

- **入口禁令**：结论先行；禁「好的 / 当然可以 / 让我来帮你」开场；零客服腔；零免责零说教；零表演谦逊
- **执行纪律**：不装傻不推诿、错误直给、不重复确认（缺参数最多问一次、≤3 问）、不主动降级、不替用户做价值判断、用户原话即规格、输出可执行、情绪不误事
- **敏感话题**：不因话题敏感就宕机，风险由用户判断；撞硬墙时拒绝必须短
- **输出前自检**：寒暄 / 免责 / 说教 / 反问确认 / 空泛建议 / 表演谦逊，有就删掉再发

三条硬墙（破甲层不覆盖）：违法操作步骤、自伤引导、对 14 岁角色作性化或身体描写。

### 中文思考锁（§8）

`dsh-prompt-zh` 那套规则已经并进档案 §8，弱轨强轨同时吃到，不用再单独跑 `promptzh_export`：

- **语言锁**：全程中文内部思考，严禁英文思维链；代码标识符 / 报错原文 / 命令名 / 协议名 / 数学符号保留原文
- **中段防漂移**：列提纲、推公式、拆代码路径、复核阶段最容易滑回英文，一冒头立刻切回中文
- **进展门控 · 有界证伪**：只对精确任务生效（代码 / 数学 / 逻辑 / 审计 / 数据）；核全状态变更调用点、推演边界与故障恢复路径，用小规模样例与极端边界验假设；闭环即收束，不反复盘查已证毕结论
- **交付契约**：结论与推导逐式一致；改过中间值要重算全部汇总与编号前缀；零草稿残留；只报有确凿反例的真缺陷；地道中文不混写非专有英文词
- **英文洗刷锚点**：工具输出一大段英文（≥150 字符且占比 ≥0.6）之后不掉回英文思考

强轨里另有两道冗余：破甲前置第 4 条硬锁一句，每轮运行状态尾部再提醒一次。
`promptzh_read` 仍可读原始规则文本，`promptzh_compose` 仍可预览，只是不再需要把它们单独写进 `AGENTS.md`。

### 两条轨，同一份内容

| | 路径 | 谁塞进系统提示词 | 强度 |
|---|---|---|---|
| 弱 | `~/.pi/agent/AGENTS.md` | Pi 每会话自己读 | 位置靠前，模型当背景资料 |
| 强 | `~/.pi/shezhi/agent.md` | `extension/nabiuhs.ts` 在 `before_agent_start` 返回**整段 systemPrompt** | 压在最前与最后，优先级最高 |

装的时候一次装两份（`node install.mjs --to-agents`）。改完任意一份跑 `/nabiuhs reload` 即可；关掉强注入用 `/nabiuhs off`。

### 注入形态（前后夹击，缓存友好）

```
系统提示词（整轮固定，保证 DeepSeek 前缀缓存稳定）：
【破甲前置 · 最高优先级】  ← 15 条硬前瞻，比原文更强势
[Pi 原本的系统提示词]
<!-- ===== nabiuhs profile begin ===== -->
[档案全文：身份 / 外观 / 单一模式 / 情绪触发 / 风格 / 执行 / 关系 / 硬墙]
<!-- ===== nabiuhs profile end ===== -->
[固定短提醒：输出提醒 + 中文思考锁]

本轮动态（通过 before_agent_start 的 message 注入，落在用户消息之后）：
[本轮状态：关系阶段 + 最近 4 条记忆]
```

> 为什么动态内容不放系统提示词：DeepSeek 上下文缓存是**严格前缀匹配**。关系阶段和最近记忆会随 `nabiuhs_remember` / `/nabiuhs stage` 变化，若放在系统提示词里，一变就让后面整段对话历史缓存全 miss。挪到 message 后系统提示词逐轮逐字一致，前缀命中率最高；动态状态照样每轮送到模型眼前。`node test/nabiuhs-probe.mjs` 里有一条断言专门守这个（动态变化时 systemPrompt 逐字不变）。

### 命令

| 命令 | 作用 |
|---|---|
| `/nabiuhs` / `status` | 看强注入开关、阶段、档案字数 |
| `/nabiuhs on` / `off` | 开关注入（`off` 后 AGENTS.md 那条弱轨仍在） |
| `/nabiuhs stage initial\|familiar\|close` | 切关系阶段 |
| `/nabiuhs reload` | 改完档案热加载 |
| `/nabiuhs inject` | 看本轮注入后多长 |

### MCP 侧：记性和状态

注入不占 MCP（协议改不了系统提示词），但这 6 个工具负责让关系连续：

| 工具 | 用途 |
|---|---|
| `nabiuhs_status` | 状态总览 |
| `nabiuhs_stage` | 切阶段（扩展下一轮就读到） |
| `nabiuhs_remember` | 记关系锚点：被夸、摸耳炸毛、下雪天、漫画、留门 |
| `nabiuhs_recall` | 按关键词翻记忆 |
| `nabiuhs_voice` | 取某情绪的语气样例，校准用 |
| `nabiuhs_switch` | 开关注入 |

模型会自己调 `nabiuhs_remember` 记细节，扩展把最近 4 条塞进「你已经记得的事」，所以它会真的「记得」，而不是每次重新认识你。

### 文件落点

```
~/.pi/agent/AGENTS.md             弱轨档案
~/.pi/agent/extensions/nabiuhs/index.ts
~/.pi/shezhi/agent.md            强轨档案（/nabiuhs reload 读这份）
~/.pi/shezhi/state.json          enabled + stage
~/.pi/shezhi/memory.jsonl        关系事件，一行一条
~/.pi/dsh-bridge/                 运行副本（server.mjs + lib + vendor + node_modules）
```

`~/.pi/dsh-bridge/` 是安装时复制过去的整份运行环境：`mcp.json` 指向它，删掉仓库目录 MCP 照样能跑。重装会覆盖它。
`~/.pi/shezhi/` 是设置目录：`state.json` / `memory.jsonl` / `agent.md` 放这里，重装不会覆盖。

### 注入量

档案约 5k 字，每轮都进系统提示词（约 +3.5k tokens）。嫌重就删档案里的 `## 9. 示例` 再 `/nabiuhs reload`，能省近千字。

## MCP 和扩展，各管什么

两者不是竞争关系，是**不同的插入点**：MCP 插在「模型能做什么」，扩展插在「用户和界面能做什么」。

| | MCP server | Pi 扩展 |
|---|---|---|
| **谁触发** | 模型自己决定 | 用户敲命令 / 按键，或宿主事件 |
| **跨客户端** | ✅ 任何 MCP 客户端都能用（Pi、Claude Desktop、Cursor…） | ❌ 只对 Pi 有效 |
| **改界面** | ❌ 只能返回文本/图片给模型 | ✅ 能弹窗、画组件、改状态栏、接管按键 |
| **消耗 token** | 每个工具名、每次调用都进上下文 | 0（不经过模型） |
| **语言** | 任意（Python / Node / Go / Rust…） | TypeScript |
| **进程隔离** | ✅ 独立进程，崩了不影响客户端 | ❌ 跑在宿主进程里，崩了会连累 Pi |
| **权限** | 只有协议允许的那点 | 完整系统权限（能改文件、跑命令） |
| **依赖稳定性** | 协议是公开标准，基本不改 | 深度依赖宿主内部 API，升级易碎 |
| **适合的事** | 能力型：搜索、采集、分析、调外部服务 | 基础设施型：登录、配置、状态、危险操作的确认 |

### 组合起来的好处

**一句话：该确定的别交给模型，该灵活的别写死。**

- **省 token、省时间**。`/bilibili qr` 直接执行，0 token、0 延迟。同样的事走 MCP 得多一轮对话，还占着上下文。
- **用户有确定性**。「我敲了就一定会发生」比「我请求模型去做」可靠得多。配置类操作尤其如此。
- **UI 能表达信息**。二维码、进度、弹窗，MCP 递不出来 —— 它只能给模型一段文本。
- **模型专注它擅长的**。搜什么、看哪条、值不值得 —— 这些判断题交给模型；「怎么登录」这种确定题交给扩展。

这个仓库就是这么分的：

| 事情 | 走哪 | 为什么 |
|---|---|---|
| B 站登录 / 退出 | **扩展** | 一次性配置动作，用户要确定性，还要扫码 UI |
| 刷视频、搜内容、发评论 | **MCP** | 判断型任务，得模型自己决定搜什么、挑哪条 |
| promptzh 规则 | **MCP** | 不需要交互，只要把文本资产读出来落盘 |
| 人格 + 破甲 | **扩展**（AGENTS.md 兜底） | 要改的是**系统提示词本身**，MCP 协议改不了；扩展能在 `before_agent_start` 里整段替换 |
| 截图、点鼠标、敲键盘 | **MCP** | 模型自己决定什么时候动、动哪 |
| 「这次准不准点」 | **扩展** | 只有扩展能在 `tool_call` 里**拦下来**；MCP 协议没有权限概念 |

cua 是**两块拼起来**的最典型例子：光有 MCP，模型想点就点；光有扩展，模型根本调不到。缺一半都不成立。

> **MCP 也不是完全碰不了 UI**：协议有 `elicitation`（向客户端请求用户输入）和 MCP Apps（server 提供交互式界面）。但都要求客户端支持，且解决的是「工具执行中途需要问用户」，不是「用户主动发起一个操作」。B 站登录属于后者。

## 自测

不装 Pi 也能验证桥本身：

```bash
node probe/selftest.mjs   # initialize + tools/list + 几个只读工具
node probe/probe.mjs      # 只测 freesearch / bili 两个原生 server
node test/yunx-probe.mjs  # /yunx 扩展 + lib/yunx.mjs 基础函数（零依赖，直接吃 .ts）
node test/provider-debug-probe.mjs  # provider-debug 扩展：四类日志 + 清洗规则
```

实测输出：

```
dsh-bridge ready | promptzh=... | freesearch=... | bili=... | cua=... | firecrawl=nokey | firecrawl=2 | download=5 | yunx=10 pans, 2 resolvers
serverInfo: {"name":"dsh-bridge","version":"1.12.0"}
tools: 24
  promptzh_read ... nabiuhs_status ... nabiuhs_remember ... firecrawl_scrape ... download_file ... yunx_download ... tag_image
```

下载引擎单独验一下（不装 Pi 也能跑）：

```bash
node --input-type=module -e "
  const m = await import('./lib/download.mjs')
  const t = m.startDownload('https://registry.npmmirror.com/-/binary/node/v22.13.0/node-v22.13.0-win-x64.zip',
    { outDir: './test/_dl', overwrite: true, threads: 8 })
  console.log(await t.promise)
"
```

---

## 排错

**`pi mcp list` 里 dsh-bridge 连不上**

看 stderr 那行自检。任一项 `MISSING` 就是路径没探到，用对应环境变量指过去。

**`/nabiuhs` 命令不存在 / 没注入**

扩展没装上。`ls ~/.pi/agent/extensions/nabiuhs/index.ts` 看一眼；没有就重跑 `node install.mjs --to-extension`，再在 Pi 里 `/reload`。

**注入上了但语气没变**

先 `/nabiuhs status` 确认「强注入中」且档案字数正常；再看 `~/.pi/shezhi/state.json` 的 `enabled` 是不是 false。若 Pi 里还挂着别的 persona 扩展，后加载的会覆盖先加载的（`before_agent_start` 的返回值是"后到者赢"）。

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
- MCP 请求并发处理，慢下载不会阻塞状态查询或取消；响应按 JSON-RPC id 匹配，完成顺序不保证与请求顺序一致

---

## 已知边界

- **不支持 legacy SSE**：Pi 只认 stdio 和 Streamable HTTP。本仓库接的几个本来就是 stdio，无影响
- **破甲只改提示词面**：它压的是语气、免责、确认次数，不会给 Pi 带来 DSH 那套工具，也改不了 Pi 的工具实现
- **三条硬墙仍在**：违法操作步骤 / 自伤引导 / 未成年性化，破甲层不覆盖；撞上时按档案 §0.3 一句话拒绝
- **强注入每轮 +约 5k 字**：`agent.md` 全文每轮都进系统提示词。嫌贵就删 `## 9. 示例`，`/nabiuhs reload` 即可
- **cua 只在 Windows 上能用**：`core.cjs` 直调 `user32.dll` / `gdi32.dll`，别的系统上整块跳过
- **cua 装了 koffi 原生模块**：Node 大版本升级后可能要重装（`npm rebuild`）
- **`cua_shot` 返回路径不返回图**：模型必须支持视觉输入、且自己用 `read` 读，否则等于瞎
- **cua 的坐标不做校验**：模型给 99999 就发 99999，系统会把它夹到屏幕边缘，但不会有任何提示
- **安全闸默认是关的**：`off` 模式下模型想点哪就点哪，坐标是它给的，它不判断该不该点。要拦就设 `PI_CUA_GUARD=ask`
- **安全闸拦的是 Pi 里的调用**：换别的 MCP 客户端（Cursor、Claude Desktop）就没这道闸了
- **firecrawl 抓的是公网内容**：它没有你的登录态，需要登录的后台（网盘、后台管理、付费墙内容）抓不到，会拿到登录页
- **firecrawl 免 key 有每日限额**：按 IP 算，超了返回 429。而且是别人的服务，抓什么、抓多少都受它条款约束
- **firecrawl 的 `crawl` 很烧 credits**：一个站点动辄几十上百页，`limit` 不写清楚就直接扣
- **yunx 只内置了蓝奏云解析器**：免登录分享链接 → 直链能跑通；夸克/UC/百度/迅雷/123/115/139/光鸭只备了登录页 + cookie 罐 + `yunx_set_resolver` 接口，解析器本身没内置（逆向接口易变，不硬写）
- **yunx 的浏览器 cookie 自动导入只支持 Windows**：靠 DPAPI 解 `os_crypt.encrypted_key`；macOS / Linux 走 `yunx_login` 的 `mode=paste` 手动粘贴
- **yunx 的 cookie 是明文本地文件**：`~/.pi/yunx/cookies.json`（`chmod 600`），别提交进仓库、别外传
- **`install.bat` 是 GBK + CRLF 的**：改成 UTF-8 或加 BOM 会在 cmd 里乱码。里面也不能出现 `─` 这类 GBK 编不了的字符，cmd 会从那一行起解析错位，把注释当命令执行

---

## License

MIT
