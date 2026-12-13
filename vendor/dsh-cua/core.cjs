// 引擎核心。click / move / key / focus。
// 用法：
//   node engine.cjs click <x> <y> [button]     button: left|right|middle，默认 left
//   node engine.cjs move <x> <y>
//   node engine.cjs key <combo> [holdMs]       例：enter / ctrl+s / w
//   node engine.cjs focus <hwnd|标题片段>
//   node engine.cjs windows
//   node engine.cjs shot <out.jpg> [quality]
if (globalThis.__CUA_CORE_EXPORTS__) { module.exports = globalThis.__CUA_CORE_EXPORTS__; return; }
const REG = (globalThis.__CUA_TYPES__ = globalThis.__CUA_TYPES__ || {});
const T = (name, fields) => REG[name] || (REG[name] = koffi.struct(name, fields));
const U = (name, fields) => REG[name] || (REG[name] = koffi.union(name, fields));
const path = require('path');
const fs = require('fs');
const koffi = require('koffi');
const jpeg = require('jpeg-js');

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const dwmapi = koffi.load('dwmapi.dll');


const CI_NAME = 'CURSORINFO_v2';
const CURSORINFO = T(CI_NAME, { cbSize: 'uint32', flags: 'uint32', hCursor: 'void *', px: 'long', py: 'long' });
const SetPixelV = gdi32.func('bool __stdcall SetPixelV(void *hdc, int x, int y, uint32 color)');
const GetCursorInfo = user32.func('bool __stdcall GetCursorInfo(_Inout_ ' + CI_NAME + ' *pci)');
const DrawIconEx = user32.func('bool __stdcall DrawIconEx(void *hdc, int x, int y, void *hIcon, int cx, int cy, uint32 istep, void *flicker, uint32 flags)');

const SRCCOPY = 0x00cc0020;
const CAPTUREBLT = 0x40000000;
const DIB_RGB_COLORS = 0;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;

const INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_SCANCODE = 0x0008;
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;

T('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
T('POINT', { x: 'long', y: 'long' });
T('BITMAPINFOHEADER', {
  biSize: 'uint32', biWidth: 'long', biHeight: 'long', biPlanes: 'uint16',
  biBitCount: 'uint16', biCompression: 'uint32', biSizeImage: 'uint32',
  biXPelsPerMeter: 'long', biYPelsPerMeter: 'long', biClrUsed: 'uint32', biClrImportant: 'uint32',
});
T('BITMAPINFO', { bmiHeader: 'BITMAPINFOHEADER', bmiColors: 'uint32[3]' });
T('MOUSEINPUT', { dx: 'long', dy: 'long', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
T('KEYBDINPUT', { wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
U('INPUTUNION', { mi: 'MOUSEINPUT', ki: 'KEYBDINPUT' });
T('INPUT', { type: 'uint32', _pad: 'uint32', u: 'INPUTUNION' });

const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(void *hwnd, intptr_t lParam)');

const SetProcessDpiAwarenessContext = user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr_t value)');
const GetDC = user32.func('void * __stdcall GetDC(void *hwnd)');
const ReleaseDC = user32.func('int __stdcall ReleaseDC(void *hwnd, void *hdc)');
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
const CreateCompatibleDC = gdi32.func('void * __stdcall CreateCompatibleDC(void *hdc)');
const CreateCompatibleBitmap = gdi32.func('void * __stdcall CreateCompatibleBitmap(void *hdc, int w, int h)');
const SelectObject = gdi32.func('void * __stdcall SelectObject(void *hdc, void *obj)');
const DeleteObject = gdi32.func('bool __stdcall DeleteObject(void *obj)');
const DeleteDC = gdi32.func('bool __stdcall DeleteDC(void *hdc)');
const BitBlt = gdi32.func('bool __stdcall BitBlt(void *dst, int x, int y, int w, int h, void *src, int sx, int sy, uint32_t rop)');
const GetDIBits = gdi32.func('int __stdcall GetDIBits(void *hdc, void *bmp, uint32_t start, uint32_t lines, void *bits, _Inout_ BITMAPINFO *bmi, uint32_t usage)');

const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr_t lParam)');
const enumProcPtr = koffi.pointer(EnumWindowsProc);
const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(void *hwnd, void *buf, int max)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(void *hwnd)');
const IsIconic = user32.func('bool __stdcall IsIconic(void *hwnd)');
const IsZoomed = user32.func('bool __stdcall IsZoomed(void *hwnd)');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(void *hwnd, _Out_ RECT *rect)');
const GetClassNameW = user32.func('int __stdcall GetClassNameW(void *hwnd, void *buf, int max)');
const DwmGetWindowAttribute = dwmapi.func('long __stdcall DwmGetWindowAttribute(void *hwnd, uint32_t attr, _Out_ RECT *rect, uint32_t size)');
const ShowWindow = user32.func('bool __stdcall ShowWindow(void *hwnd, int cmd)');
const SwitchToThisWindow = user32.func('void __stdcall SwitchToThisWindow(void *hwnd, bool alt)');
const GetForegroundWindow = user32.func('void * __stdcall GetForegroundWindow()');
const AttachThreadInput = user32.func('bool __stdcall AttachThreadInput(uint32 tidAttach, uint32 tidAttachTo, bool fAttach)');
const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32 *pid)');
const GetCurrentThreadId = koffi.load('kernel32.dll').func('uint32 __stdcall GetCurrentThreadId()');
const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(void *hwnd)');
const SetCursorPos = user32.func('bool __stdcall SetCursorPos(int x, int y)');
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT *p)');
const SendInput = user32.func('uint32_t __stdcall SendInput(uint32_t count, INPUT *inputs, int size)');
const MapVirtualKeyW = user32.func('uint32_t __stdcall MapVirtualKeyW(uint32_t code, uint32_t type)');
const VkKeyScanW = user32.func('short __stdcall VkKeyScanW(uint16_t ch)');

try { SetProcessDpiAwarenessContext(-4); } catch {}

function cursorPos() {
  const p = { x: 0, y: 0 }; GetCursorPos(p);
  const k = dpiScale() || 1;
  return { x: Math.round(p.x / k), y: Math.round(p.y / k) };
}

function screenSize() { return { w: GetSystemMetrics(78) || 1920, h: GetSystemMetrics(79) || 1080 }; }

function shot(outFile, quality = 80) {
  const { w, h } = screenSize();
  const screen = GetDC(null);
  const mem = CreateCompatibleDC(screen);
  const bmp = CreateCompatibleBitmap(screen, w, h);
  const old = SelectObject(mem, bmp);
  try {
    if (!BitBlt(mem, 0, 0, w, h, screen, 0, 0, SRCCOPY | CAPTUREBLT)) throw new Error('BitBlt 失败');
    try {
      const ci = { cbSize: 24, flags: 0, hCursor: null, px: 0, py: 0 };
      // 再画一个红十字，箭头太小看不见时也能定位（RGB 0x0000FF 是红：COLORREF 是 0x00BBGGRR）
      try {
        const cx = ci.px, cy = ci.py;
        for (let d = -14; d <= 14; d++) { SetPixelV(mem, cx + d, cy, 0x0000ff); SetPixelV(mem, cx, cy + d, 0x0000ff); }
      } catch (e) {}
      if (GetCursorInfo(ci) && (ci.flags & 0x0001)) {
        DrawIconEx(mem, ci.ptScreenPos.x, ci.ptScreenPos.y, ci.hCursor, 0, 0, 0, null, 0x0003);
      }
    } catch (e) { /* 画不上就算了，别影响截图本身 */ }
    const buf = Buffer.alloc(w * h * 4);
    const bmi = { bmiHeader: { biSize: 40, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: 0, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0 }, bmiColors: [0, 0, 0] };
    if (!GetDIBits(mem, bmp, 0, h, buf, bmi, DIB_RGB_COLORS)) throw new Error('GetDIBits 失败');
    for (let i = 0; i < buf.length; i += 4) { const b = buf[i]; buf[i] = buf[i + 2]; buf[i + 2] = b; buf[i + 3] = 255; }
    // 红十字画进像素：直接把光标位置那几行几列涂红，比 SetPixelV 稳
    try {
      const cp = { x: 0, y: 0 }; GetCursorPos(cp);
      const cx = cp.x, cy = cp.y;
      const put = (x, y) => {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        const o = (y * w + x) * 4;
        buf[o] = 255; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 255;
      };
      for (let d = -12; d <= 12; d++) { put(cx + d, cy); put(cx, cy + d); }
    } catch (e) {}
    const enc = jpeg.encode({ data: buf, width: w, height: h }, quality);
    fs.writeFileSync(outFile, enc.data);
    return { w, h, bytes: enc.data.length, file: outFile };
  } finally {
    SelectObject(mem, old); DeleteObject(bmp); DeleteDC(mem); ReleaseDC(null, screen);
  }
}

function zoom(x, y, w, h, scale, outFile, quality) {
  // 截一小块，按 scale 倍放大存图。返回的坐标换算我写在返回值里：
  // 屏幕坐标 = 区域左上角 + 放大图里的偏移 / scale
  const s = Math.max(2, Math.min(8, Number(scale) || 4));
  const zx = Math.max(0, Math.round(x)), zy = Math.max(0, Math.round(y));
  const zw = Math.min(screenSize().w - zx, Math.round(w)), zh = Math.min(screenSize().h - zy, Math.round(h));
  const screen = GetDC(null);
  const mem = CreateCompatibleDC(screen);
  const bmp = CreateCompatibleBitmap(screen, zw, zh);
  const old = SelectObject(mem, bmp);
  try {
    if (!BitBlt(mem, 0, 0, zw, zh, screen, zx, zy, SRCCOPY | CAPTUREBLT)) throw new Error('BitBlt 失败');
    const buf = Buffer.alloc(zw * zh * 4);
    const bmi = { bmiHeader: { biSize: 40, biWidth: zw, biHeight: -zh, biPlanes: 1, biBitCount: 32, biCompression: 0, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0 }, bmiColors: [0, 0, 0] };
    if (!GetDIBits(mem, bmp, 0, zh, buf, bmi, DIB_RGB_COLORS)) throw new Error('GetDIBits 失败');
    for (let i = 0; i < buf.length; i += 4) { const b = buf[i]; buf[i] = buf[i + 2]; buf[i + 2] = b; buf[i + 3] = 255; }
    // 放大：最近邻
    const W = zw * s, H = zh * s;
    const big = Buffer.alloc(W * H * 4);
    for (let yy = 0; yy < H; yy++) {
      const sy = Math.floor(yy / s);
      for (let xx = 0; xx < W; xx++) {
        const sx = Math.floor(xx / s);
        const so = (sy * zw + sx) * 4, to = (yy * W + xx) * 4;
        big[to] = buf[so]; big[to + 1] = buf[so + 1]; big[to + 2] = buf[so + 2]; big[to + 3] = 255;
      }
    }
    // 每 10 个原始像素画一条浅灰网格，方便数格子
    for (let gx = 0; gx < zw; gx += 10) for (let yy = 0; yy < H; yy++) { const o = (yy * W + gx * s) * 4; big[o] = 200; big[o + 1] = 200; big[o + 2] = 200; }
    for (let gy = 0; gy < zh; gy += 10) for (let xx = 0; xx < W; xx++) { const o = (gy * s * W + xx) * 4; big[o] = 200; big[o + 1] = 200; big[o + 2] = 200; }
    const enc = jpeg.encode({ data: big, width: W, height: H }, quality || 85);
    fs.writeFileSync(outFile, enc.data);
    return { rect: { x: zx, y: zy, w: zw, h: zh }, scale: s, w: W, h: H, file: outFile, hint: '屏幕坐标 = rect.x + 图中x/scale' };
  } finally {
    SelectObject(mem, old); DeleteObject(bmp); DeleteDC(mem); ReleaseDC(null, screen);
  }
}

function windowRect(hwnd) {
  const r = {};
  if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, r, 32) !== 0) GetWindowRect(hwnd, r);
  return { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top };
}

function windowsAll() {
  const list = [];
  EnumWindows(koffi.register((hwnd) => {
    if (!IsWindowVisible(hwnd)) return true;
    const tbuf = Buffer.alloc(512 * 2);
    const n = GetWindowTextW(hwnd, tbuf, 512);
    if (!n) return true;
    const title = tbuf.toString('utf16le', 0, n * 2).replace(/\0+$/, '');
    const cbuf = Buffer.alloc(256 * 2);
    const cn = GetClassNameW(hwnd, cbuf, 256);
    list.push({ hwnd: Number(koffi.address(hwnd)), title, cls: cbuf.toString('utf16le', 0, cn * 2).replace(/\0+$/, ''), minimized: IsIconic(hwnd), rect: windowRect(hwnd) });
    return true;
  }, enumProcPtr), 0);
  return list;
}

function windows() {
  return windowsAll().filter(w => !w.minimized && w.rect.w > 100 && w.rect.h > 100);
}

function findWindow(spec) {
  const all = windowsAll();
  if (/^\d+$/.test(String(spec))) return all.find(w => w.hwnd === Number(spec)) || null;
  const hit = all.find(w => w.title.includes(spec));
  return hit || null;
}

function focusWindow(spec) {
  const w = findWindow(spec);
  if (!w) throw new Error('找不到窗口：' + spec);
  if (IsIconic(w.hwnd)) ShowWindow(w.hwnd, 9); // SW_RESTORE 只对最小化的窗口用，否则会把人家的最大化还原掉
  let ok = SetForegroundWindow(w.hwnd);
  if (!ok) {
    // 后台进程直接抢前台会被系统拒；把输入线程临时接上去再抢。
    const fgThread = GetWindowThreadProcessId(GetForegroundWindow(), null);
    const me = GetCurrentThreadId();
    const mineThread = GetWindowThreadProcessId(w.hwnd, null);
    try {
      AttachThreadInput(me, mineThread, true);
      ok = SetForegroundWindow(w.hwnd);
      AttachThreadInput(me, mineThread, false);
    } catch {}
    if (!ok) { SwitchToThisWindow(w.hwnd, true); ok = true; }
  }
  return { hwnd: w.hwnd, title: w.title, foreground: !!ok };
}

function maximizeWindow(spec) {
  const w = findWindow(spec);
  if (!w) throw new Error('找不到窗口：' + spec);
  // 已经最大化就别再发 SW_MAXIMIZE：有的窗口会把它当成「还原」，直接缩成小窗。
  if (!IsZoomed(w.hwnd)) ShowWindow(w.hwnd, 3);
  SetForegroundWindow(w.hwnd);
  return { hwnd: w.hwnd, title: w.title, rect: windowRect(w.hwnd) };
}
function drag(x1, y1, x2, y2, opts) {
  const steps = (opts && opts.steps) || 24;
  const holdMs = (opts && opts.holdMs) || 60;
  const button = (opts && opts.button) || 'left';
  moveTo(x1, y1);
  const downF = { left: MOUSEEVENTF_LEFTDOWN, right: MOUSEEVENTF_RIGHTDOWN, middle: MOUSEEVENTF_MIDDLEDOWN }[button];
  const upF = { left: MOUSEEVENTF_LEFTUP, right: MOUSEEVENTF_RIGHTUP, middle: MOUSEEVENTF_MIDDLEUP }[button];
  mouseEvent(downF);
  { const dd = (opts && opts.downDelayMs) || 120; const tq = Date.now(); while (Date.now() - tq < dd); }
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    moveTo(Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t));
    const t0 = Date.now(); const ms = (opts && opts.stepMs) || 15; while (Date.now() - t0 < ms);
  }
  const t1 = Date.now(); while (Date.now() - t1 < holdMs);
  mouseEvent(upF);
  return { from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, steps, button };
}

function moveTo(x, y) {
  const k = dpiScale();
  if (!SetCursorPos(Math.round(x * k), Math.round(y * k))) throw new Error('SetCursorPos 失败');
}

// 截图走物理像素（GetSystemMetrics 78/79），SetCursorPos 走逻辑像素。
// 桌面 125% 缩放时两者差 0.8，不换算就会整体偏 25%。
function dpiScale() {
  try {
    const phys = screenSize().w || 1920;
    const logi = GetSystemMetrics(0) || phys;
    const k = logi / phys;
    return (k > 0 && k <= 1) ? k : 1;
  } catch (e) { return 1; }
}

function mouseEvent(flags, data = 0) {
  const inp = { type: INPUT_MOUSE, _pad: 0, u: { mi: { dx: 0, dy: 0, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 } } };
  const sent = SendInput(1, inp, koffi.sizeof('INPUT'));
  if (sent !== 1) throw new Error('SendInput 失败');
}

function click(x, y, button = 'left') {
  moveTo(x, y);
  const down = { left: MOUSEEVENTF_LEFTDOWN, right: MOUSEEVENTF_RIGHTDOWN, middle: MOUSEEVENTF_MIDDLEDOWN }[button];
  const up = { left: MOUSEEVENTF_LEFTUP, right: MOUSEEVENTF_RIGHTUP, middle: MOUSEEVENTF_MIDDLEUP }[button];
  if (!down) throw new Error('未知按键：' + button);
  mouseEvent(down);
  mouseEvent(up);
  return { x, y, button, cursor: cursorPos() };
}

function scroll(amount) { mouseEvent(MOUSEEVENTF_WHEEL, (amount * 120) >>> 0); return { amount }; }

const VK = {
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20, back: 0x08, backspace: 0x08,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  delete: 0x2e, insert: 0x2d, ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, cmd: 0x5b,
};
for (const c of 'abcdefghijklmnopqrstuvwxyz') VK[c] = 0x41 + c.charCodeAt(0) - 97;
for (const d of '0123456789') VK[d] = 0x30 + Number(d);
for (let i = 1; i <= 12; i++) VK['f' + i] = 0x70 + i - 1;

function vkOf(token) {
  const t = token.toLowerCase();
  if (VK[t] !== undefined) return VK[t];
  if (t.length === 1) {
    const s = VkKeyScanW(t.charCodeAt(0));
    if (s !== -1) return s & 0xff;
  }
  throw new Error('不认识的键：' + token);
}

function keyPress(combo, holdMs = 0) {
  const raw = String(combo);
  const tokens = raw.split('+').map(s => s.trim()).filter(Boolean);
  // 单个可打印字符：用 VkKeyScanW 拿到「要不要按住 shift」，否则 ? : = + 这些会变成别的键。
  const plan = []; // [{vk, needShift}]
  for (const tok of tokens) {
    if (tok.length === 1 && !/[a-z0-9]/i.test(tok)) {
      const s = VkKeyScanW(tok.charCodeAt(0));
      if (s !== -1) { plan.push({ vk: s & 0xff, needShift: (s & 0x0100) !== 0 }); continue; }
    }
    plan.push({ vk: vkOf(tok), needShift: false });
  }
  const SHIFT = 0x10;
  const anyShift = plan.some(p => p.needShift);
  if (anyShift) keyEvent(SHIFT, false);
  for (const p of plan) keyEvent(p.vk, false);
  if (holdMs > 0) { const t0 = Date.now(); while (Date.now() - t0 < holdMs); }
  for (const p of [...plan].reverse()) keyEvent(p.vk, true);
  if (anyShift) keyEvent(SHIFT, true);
  return { combo: raw, count: plan.length, holdMs };
}

function keyEvent(vk, up) {
  const scan = MapVirtualKeyW(vk, 0);
  const EXT_VKS = [0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2d,0x2e,0x5b,0x5c,0x5d,0x6f,0x90,0xa3,0xa5,0x2c];
  const isExtended = EXT_VKS.indexOf(vk) >= 0;
  const flags = (up ? KEYEVENTF_KEYUP : 0) | KEYEVENTF_SCANCODE | (isExtended ? KEYEVENTF_EXTENDEDKEY : 0);
  const inp = { type: INPUT_KEYBOARD, _pad: 0, u: { ki: { wVk: 0, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } };
  const sent = SendInput(1, inp, koffi.sizeof('INPUT'));
  if (sent !== 1) throw new Error('SendInput 键盘失败');
}


// 把一段文本塞进剪贴板再 ctrl+v：中文、大写、空格都稳
function pasteText(text) {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { spawnSync } = require('child_process');
  const file = path.join(os.tmpdir(), 'cua-paste-' + Date.now() + '.txt');
  fs.writeFileSync(file, String(text), 'utf8');
  spawnSync('powershell', ['-NoProfile', '-Command', "Get-Content -Raw -Encoding UTF8 '" + file + "' | Set-Clipboard"], { windowsHide: true });
  keyPress('ctrl+v');
  try { fs.unlinkSync(file); } catch (e) {}
  return { pasted: String(text).length };
}

module.exports = {
  pasteText, drag, zoom, shot, windows, windowsAll, maximizeWindow, findWindow,
  focusWindow, click, moveTo, keyPress, scroll, windowRect, screenSize, cursorPos,
};
globalThis.__CUA_CORE_EXPORTS__ = module.exports;