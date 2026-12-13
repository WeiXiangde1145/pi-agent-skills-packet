# vendor/dsh-cua

取自 https://github.com/asdsa121/dsh-cua  v0.1.9 (MIT, commit 1d21ab9)

| 文件 | 用途 | 改过吗 |
|---|---|---|
| `core.cjs` | Win32 直调：koffi 加载 user32/gdi32/dwmapi，SendInput / BitBlt / EnumWindows | **改了两行 require**（见下） |
| `hud.cjs` | 屏幕顶部横条（当前未接入，留给将来） | **未改** |

## 唯一的改动

上游 `core.cjs` 第 15-16 行用的是**绝对路径 require**：

```js
const koffi = require(path.join(__dirname, 'node_modules', 'koffi'));
const jpeg  = require(path.join(__dirname, 'node_modules', 'jpeg-js'));
```

因为上游把依赖装在自己目录下。本仓库把 `core.cjs` 放在 `vendor/dsh-cua/`，
依赖装在**仓库根**的 `node_modules`，绝对路径就找不到了。

改成标准模块解析，Node 会自己从 `__dirname` 往上找到仓库根：

```js
const koffi = require('koffi');
const jpeg  = require('jpeg-js');
```

**上游更新时**：重新 vendor 后，记得把这两行再改成上面这样，否则 cua 会报
`Cannot find module '.../vendor/dsh-cua/node_modules/koffi'`。

`hud.cjs` 未改，也未被接入（悬浮条在 MCP 场景下没意义，省得每次动手弹提示）。
