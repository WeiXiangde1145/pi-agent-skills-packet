# pi-view

给 [Pi](https://github.com/earendil-works/pi) 的终端客户端。**不是 MCP 服务**——MCP 是给模型递工具的，管不到 Pi 的界面怎么画。要看到思考、工具、状态，只能接管它的输出流。

Pi 自带 `--mode rpc`，会往外吐完整的事件流（`thinking_delta`、`tool_execution_start`、`agent_settled`……）。这个客户端起一个 `pi --mode rpc` 子进程，把事件流画成：

```
 / 思考中 12.4s        2 工具在跑 · 18.3k tok · $0.021 · think:medium
-----------------------------------------------------------------------
> 帮我看看这个仓库能不能接上 Pi
  > 思考 8.2s                                    ← 思考完自动折叠成一行
看完了。purge 那 15 个工具确实没用……
  + bash: grep -rn purge server.mjs  [ok 880ms]  ← 工具卡片，带耗时
    server.mjs: 已无 purge 引用
- 上下文已压缩：150k → 32k tokens
-----------------------------------------------------------------------
>
Enter 发送  Ctrl+C 中断  Esc 中断+清队列  Ctrl+T 折叠思考  Ctrl+Q 退出
```

## 它解决什么

Pi 自己的 TUI 不告诉你四件事：

| 你看不到 | pi-view 给你 |
|---|---|
| 它在不在想 | 状态行 `思考中 12.4s`，带实时计时 |
| 想的是什么 | 思考块，流式展开；**想完自动折叠**成 `> 思考 8.2s` |
| 在跑哪个工具 | `* bash: 命令摘要`，完成后变 `+ bash … [ok 880ms]`，失败变 `! … [失败]` |
| 什么时候停了 | 状态行变 `已中断`，没跑完的工具标 `[中断]` |

另外还显示 token 用量、累计花费、思考级别、排队消息数、上下文压缩、自动重试。

## 装

零依赖，不需要 `npm install`。只要 Node ≥ 18（Pi 本身要求 22）。

把整个目录拷到电脑上，直接跑：

```bash
node pi-view.mjs
```

Windows 上如果报「找不到 pi.cmd」，用：

```bash
node pi-view.mjs --cmd pi.cmd
```

或者设个环境变量一劳永逸：

```powershell
setx PI_CMD pi.cmd
```

## 用法

```bash
node pi-view.mjs                   # 在默认目录起 pi --mode rpc
node pi-view.mjs --cwd D:\proj     # 指定工作目录
node pi-view.mjs --cmd pi.cmd      # 指定可执行文件
node pi-view.mjs --mock            # 不连真 Pi，用假事件流看界面长什么样
```

`--mock` 用来先熟悉界面，或者排查「是界面问题还是 Pi 问题」。

## 快捷键

| 键 | 作用 |
|---|---|
| `Enter` | 发送。空闲时开新回合，正在跑时按 **steer 插队**（不会报错） |
| `Ctrl+C` | 正在跑 → 中断；空闲 → 退出 |
| `Esc` | 清空排队消息再中断（跟 Pi 自己的 Esc 行为一致） |
| `Ctrl+T` | 展开 / 收起全部思考块 |
| `↑` `↓` | 上下滚动内容 |
| `PgUp` `PgDn` | 快速滚动 |
| `Ctrl+U` | 清空输入 |
| `Ctrl+L` | 强制重绘（画面花了按这个） |
| `Ctrl+Q` | 退出 |

## 为什么这么写

**不装 `@modelcontextprotocol/sdk`，也不装 `pi-tui`。** 零依赖意味着拷过去就能跑，不会因为版本漂移突然起不来。

**按 LF 切记录，不用 Node 的 `readline`。** `readline` 把 `U+2028` / `U+2029` 也当行边界，而这两个字符在 JSON 字符串里是合法的——思考内容里带一个就会把一条记录劈成两半。`lib/rpc.mjs` 自己按 `\n` 切，只剥行尾的 `\r`。

**差分渲染。** 每帧只重画变化的行（`lib/render.mjs`）。Windows 的 conhost 全屏重绘会闪，差分基本看不出来。

**按显示宽度算列。** 中日韩字符占两列，按字符数排版中文一多就错位。`strWidth` 按码点判宽，`wrap` / `clip` 都走它。

**思考块的折叠状态记在块上。** 想完自动收起；但你要是手动展开过，它就不再自动收（`userToggled`），免得跟你抢。

**窗口窄时优先丢静态信息。** 状态行右边放不下时，从末尾丢——先丢模型名，最后才丢「N 工具在跑」这种动态信息。

## 目录

```
pi-view.mjs          主程序：键盘、主循环、把三块接起来
lib/rpc.mjs          Pi 子进程 + JSONL 解析 + 命令/响应关联
lib/state.mjs        事件流 → 界面状态（块列表、折叠、耗时、用量）
lib/layout.mjs       界面状态 → 整屏该显示的行
lib/render.mjs       差分渲染 + 显示宽度计算
mock/mock-pi.mjs     假 Pi，按真实事件形状吐记录
test/render-test.mjs 离线验证：喂事件、截帧、打印
```

分层的好处是能离线测。这台开发机上没装 Pi，靠 `mock` + `render-test` 把渲染和交互逻辑跑通了：

```bash
node test/render-test.mjs --fast
```

会打出 7 个时间点的帧，肉眼扫一遍就知道状态行、思考折叠、工具卡片、中断标记对不对。

## 已知限制

- **只用到了 RPC 的一部分能力。** 目前没做：模型切换、会话切换/fork、导出 HTML、图片输入、扩展 UI 对话框（`extension_ui_request`）。这些 Pi 的 RPC 都支持，但界面还没接。
- **Windows 优先。** Linux/macOS 上应该也能跑（代码里没写死平台），但没实测。
- **滚动是整块跳的**，不是逐行像素级平滑。
- **超长工具输出只显示最后 4 行**（运行中和出错时），完整输出在 Pi 的会话文件里。

## License

MIT
