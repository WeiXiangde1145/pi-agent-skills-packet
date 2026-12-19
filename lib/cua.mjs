// ─────────────────────────────────────────────────────────────────────────────
// cua —— Windows 桌面操作（截屏 / 鼠标 / 键盘 / 窗口）
//
// 底层全部落在 ../vendor/dsh-cua/core.cjs（取自 asdsa121/dsh-cua@0.1.9，MIT，未改）。
// 这里只做两件事：把 core 的同步函数包成 MCP 工具的形状，以及写清楚每个工具
// 的 annotations —— 扩展那边的安全闸靠它决定「这次调用要不要拦」。
//
// 为什么放在 lib 里而不是全塞 server.mjs：
//   server.mjs 已经扛着 promptzh / 下载 / 看图，再塞 11 个工具会读不下去。
//   而且 cua 是**可选**的 —— 没装依赖或不是 Windows 时整块跳过，不影响桥本体。
// ─────────────────────────────────────────────────────────────────────────────

import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)

/** core.cjs 在 vendor/dsh-cua 下，它自己会去 require('koffi') / require('jpeg-js')。 */
const CORE_PATH = path.join(import.meta.dirname, '..', 'vendor', 'dsh-cua', 'core.cjs')

/**
 * 尝试加载 core.cjs。
 *
 * 失败是**正常情况**，不是错误：
 *   - 不是 Windows（koffi 加载 user32.dll 直接崩）
 *   - 没跑 npm install（koffi / jpeg-js 缺失）
 * 这时候桥应该照常提供 promptzh / 下载 / 看图，只是少 11 个 cua_* 工具。
 *
 * @returns {{ core: object, error: null } | { core: null, error: string }}
 */
export function loadCua() {
  if (process.platform !== 'win32') {
    return { core: null, error: `仅支持 Windows（当前 ${process.platform}）` }
  }
  try {
    return { core: require(CORE_PATH), error: null }
  } catch (e) {
    return { core: null, error: e?.message || String(e) }
  }
}

/**
 * 构造 11 个工具。
 *
 * annotations 的取法（这是给扩展的安全闸看的，也是 MCP 标准语义）：
 *   readOnlyHint    —— 不改系统状态，放心跑
 *   destructiveHint —— 可能造成不可撤销的影响
 *   openWorldHint   —— 能触及本机之外的世界
 *
 * `cua_shot` 特意标了 destructiveHint=false 但 openWorldHint=true：
 * 它本身不改任何东西，**但它会把整块屏幕送进模型上下文**，
 * 里面可能有密码框、私聊、支付界面。这一条才是最该被拦的。
 */
export function createCuaTools(core, { shotDir } = {}) {
  const dir = shotDir || process.env.CUA_SHOT_DIR || path.join(os.tmpdir(), 'dsh-cua')
  mkdirSync(dir, { recursive: true })

  const num = (description, extra = {}) => ({ type: 'number', description, ...extra })
  const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
  const WIN = str('可选：先把这个窗口切到前台（标题片段或句柄）再动手')

  const numOr = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)

  return [
    {
      name: 'cua_shot',
      description:
        '截当前主屏（整块屏幕），存 jpg 并返回宽高、字节数与文件路径，光标处画红十字。' +
        '所有 cua_click / cua_drag / cua_zoom 的坐标都按这张图的像素算。' +
        '⚠️ 返回的是路径不是图；要看见就得用 read 工具读它。读图需要模型支持视觉输入。',
      inputSchema: {
        type: 'object',
        properties: { quality: num('jpeg 质量 1-100，默认 80', { minimum: 1, maximum: 100 }) },
      },
      // 不改系统状态，但会把屏幕内容送进上下文
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      handler: (a) => {
        const q = Math.max(1, Math.min(100, numOr(a?.quality, 80)))
        return core.shot(path.join(dir, `cua-${Date.now()}.jpg`), q)
      },
    },
    {
      name: 'cua_zoom',
      description:
        '把屏幕上一小块放大 2-8 倍（默认 4），每 10 个原始像素画一条网格，方便数格子定位。' +
        '回执给 rect 和换算关系：屏幕坐标 = rect.x + 图内x/倍数。',
      inputSchema: {
        type: 'object',
        properties: {
          x: num('区域左上角 x'),
          y: num('区域左上角 y'),
          w: num('区域宽'),
          h: num('区域高'),
          scale: num('放大倍数 2-8，默认 4', { minimum: 2, maximum: 8 }),
        },
        required: ['x', 'y', 'w', 'h'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      handler: (a) =>
        core.zoom(
          numOr(a?.x), numOr(a?.y),
          numOr(a?.w, 100), numOr(a?.h, 100),
          numOr(a?.scale, 4),
          path.join(dir, `cua-zoom-${Date.now()}.jpg`),
          90
        ),
    },
    {
      name: 'cua_windows',
      description: '列出当前可见的顶层窗口：句柄、标题、类名、是否最小化、真实边框（含阴影外框）。不知道窗口标题时先跑这个。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      handler: () => ({ windows: core.windows() }),
    },
    {
      name: 'cua_focus',
      description: '把某个窗口切到前台。给标题片段或十进制句柄。切不动时先看 cua_windows 里的准确标题。',
      inputSchema: {
        type: 'object',
        properties: { target: str('窗口标题片段，或十进制句柄') },
        required: ['target'],
      },
      // 会抢焦点 —— 用户可能正在打字，被打断就是损失
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: (a) => core.focusWindow(String(a?.target || '')),
    },
    {
      name: 'cua_click',
      description: '把指针移到 (x,y) 并点击。坐标按 cua_shot 那张图的像素算（DPI 已按每显示器感知处理）。',
      inputSchema: {
        type: 'object',
        properties: {
          x: num('屏幕 x'),
          y: num('屏幕 y'),
          button: str('left / right / middle，默认 left', { enum: ['left', 'right', 'middle'] }),
          window: WIN,
        },
        required: ['x', 'y'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      handler: (a) => {
        if (a?.window) core.focusWindow(String(a.window))
        return core.click(numOr(a?.x), numOr(a?.y), String(a?.button || 'left'))
      },
    },
    {
      name: 'cua_move',
      description: '只把指针移到 (x,y)，不点击。游戏里配合 cua_key 的 holdMs 更好使。',
      inputSchema: {
        type: 'object',
        properties: { x: num('屏幕 x'), y: num('屏幕 y') },
        required: ['x', 'y'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: (a) => {
        const x = numOr(a?.x)
        const y = numOr(a?.y)
        core.moveTo(x, y)
        return { x, y }
      },
    },
    {
      name: 'cua_drag',
      description:
        '按住左键从 (x,y) 拖到 (x2,y2)，中间分步移动。用来拖窗口、拖文件、拖滑块。' +
        '⚠️ 游戏内拖拽别用它（分步移动游戏不认）。',
      inputSchema: {
        type: 'object',
        properties: {
          x: num('起点 x'), y: num('起点 y'),
          x2: num('终点 x'), y2: num('终点 y'),
          steps: num('中间分几步，默认 24'),
          window: WIN,
        },
        required: ['x', 'y', 'x2', 'y2'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      handler: (a) => {
        if (a?.window) core.focusWindow(String(a.window))
        return core.drag(
          numOr(a?.x), numOr(a?.y),
          numOr(a?.x2), numOr(a?.y2),
          { steps: numOr(a?.steps, 24) }
        )
      },
    },
    {
      name: 'cua_key',
      description:
        '按一个键或组合键，用扫描码发事件（字母/数字/方向键/功能键都认）。组合用 + 连，如 ctrl+s、alt+F4、win+d。' +
        '⚠️ 别用它打文字（会被输入法拦截），打文字用 cua_type。',
      inputSchema: {
        type: 'object',
        properties: {
          combo: str('如 enter、esc、tab、f5、ctrl+shift+t、w'),
          holdMs: num('按住多少毫秒再松，默认 0（游戏里走路要按住时用）'),
          window: WIN,
        },
        required: ['combo'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      handler: (a) => {
        if (a?.window) core.focusWindow(String(a.window))
        return core.keyPress(String(a?.combo || ''), numOr(a?.holdMs))
      },
    },
    {
      name: 'cua_scroll',
      description: '滚轮。正数往上，负数往下，一格算 1。',
      inputSchema: {
        type: 'object',
        properties: { amount: num('格数，比如 -3 往下滚三格') },
        required: ['amount'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: (a) => core.scroll(numOr(a?.amount)),
    },
    {
      name: 'cua_type',
      description:
        '打一段文字（中文、大小写、空格、换行都对）。走剪贴板粘贴，慢一点但不会丢字。' +
        '⚠️ 会覆盖当前剪贴板内容。',
      inputSchema: {
        type: 'object',
        properties: { text: str('要打的文字，可含中文和换行'), window: WIN },
        required: ['text'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      handler: (a) => {
        if (a?.window) core.focusWindow(String(a.window))
        return core.pasteText(String(a?.text ?? ''))
      },
    },
    {
      name: 'cua_paste',
      description: 'cua_type 的别名，语义更明确：把这段文字粘进当前焦点处。',
      inputSchema: {
        type: 'object',
        properties: { text: str('要粘的文字'), window: WIN },
        required: ['text'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      handler: (a) => {
        if (a?.window) core.focusWindow(String(a.window))
        return core.pasteText(String(a?.text ?? ''))
      },
    },
  ]
}
