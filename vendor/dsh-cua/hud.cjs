// 悬浮条 + 蓝边。
// 悬浮条：屏幕顶部居中一条半透明横条，显示「正在点击鼠标」这种人话。
// 蓝边：正在操作的那个窗口四周亮一圈蓝，窗口移动跟着走，没动作几秒后一起淡掉。
// 用法：node hud.cjs        （由 index.js 按配置拉起；也可手动跑）
// 控制：POST http://127.0.0.1:17802/say    {"text":"正在点击鼠标"}
//       POST http://127.0.0.1:17802/frame  {"x":100,"y":200} 或 {"title":"记事本"}
//       POST http://127.0.0.1:17802/hide
const path = require('path');
const http = require('http');
const koffi = require(path.join(__dirname, 'node_modules', 'koffi'));

const PORT = Number(process.env.DSH_CUA_HUD_PORT || 17802);
const W = 640;
const H = 40;
const IDLE_MS = 5000;
const ALPHA_ON = Math.max(0, Math.min(255, Number(process.env.DSH_CUA_HUD_ALPHA || 200)));
const BORDER = 7;          // 蓝边宽度
const BLUE = 0x00fe6b4d;   // #4D6BFE（GDI 是 BGR）
const KEYCOLOR = 0x00010101; // 蓝边窗里这个颜色是透明的

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');

const WNDPROC = koffi.proto('intptr_t __stdcall WndProc(void *hwnd, uint32 msg, uintptr_t wParam, intptr_t lParam)');
const WNDCLASSW = koffi.struct('HUD_WNDCLASSW', {
  style: 'uint32',
  lpfnWndProc: koffi.pointer(WNDPROC),
  cbClsExtra: 'int',
  cbWndExtra: 'int',
  hInstance: 'void *',
  hIcon: 'void *',
  hCursor: 'void *',
  hbrBackground: 'void *',
  lpszMenuName: 'str16',
  lpszClassName: 'str16',
});
const MSG = koffi.struct('HUD_MSG', {
  hwnd: 'void *', message: 'uint32', wParam: 'uintptr_t', lParam: 'intptr_t',
  time: 'uint32', pt_x: 'long', pt_y: 'long',
});
const RECT = koffi.struct('HUD_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const POINT = koffi.struct('HUD_POINT', { x: 'long', y: 'long' });
const PAINTSTRUCT = koffi.struct('HUD_PAINTSTRUCT', {
  hdc: 'void *', fErase: 'int', rcPaint: RECT, fRestore: 'int', fIncUpdate: 'int', rgbReserved: 'uint8[32]',
});

const RegisterClassW = user32.func('uint16 __stdcall RegisterClassW(_In_ HUD_WNDCLASSW *lpWndClass)');
const CreateWindowExW = user32.func('void * __stdcall CreateWindowExW(uint32 dwExStyle, str16 lpClassName, str16 lpWindowName, uint32 dwStyle, int x, int y, int nWidth, int nHeight, void *hWndParent, void *hMenu, void *hInstance, void *lpParam)');
const DefWindowProcW = user32.func('intptr_t __stdcall DefWindowProcW(void *hwnd, uint32 msg, uintptr_t wParam, intptr_t lParam)');
const SetLayeredWindowAttributes = user32.func('bool __stdcall SetLayeredWindowAttributes(void *hwnd, uint32 crKey, uint8 alpha, uint32 flags)');
const ShowWindow = user32.func('bool __stdcall ShowWindow(void *hwnd, int cmd)');
const BeginPaint = user32.func('void * __stdcall BeginPaint(void *hwnd, _Inout_ HUD_PAINTSTRUCT *ps)');
const EndPaint = user32.func('bool __stdcall EndPaint(void *hwnd, HUD_PAINTSTRUCT *ps)');
const GetClientRect = user32.func('bool __stdcall GetClientRect(void *hwnd, _Out_ HUD_RECT *rc)');
const InvalidateRect = user32.func('bool __stdcall InvalidateRect(void *hwnd, void *rc, bool erase)');
const UpdateWindow = user32.func('bool __stdcall UpdateWindow(void *hwnd)');
const PeekMessageW = user32.func('bool __stdcall PeekMessageW(_Inout_ HUD_MSG *msg, void *hwnd, uint32 min, uint32 max, uint32 remove)');
const TranslateMessage = user32.func('bool __stdcall TranslateMessage(HUD_MSG *msg)');
const DispatchMessageW = user32.func('intptr_t __stdcall DispatchMessageW(HUD_MSG *msg)');
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int i)');
const FillRect = user32.func('int __stdcall FillRect(void *hdc, _In_ HUD_RECT *rc, void *brush)');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(void *hwnd, _Out_ HUD_RECT *rc)');
const SetWindowPos = user32.func('bool __stdcall SetWindowPos(void *hwnd, void *after, int x, int y, int cx, int cy, uint32 flags)');
const IsWindow = user32.func('bool __stdcall IsWindow(void *hwnd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(void *hwnd)');
const WindowFromPoint = user32.func('void * __stdcall WindowFromPoint(HUD_POINT pt)');
const GetAncestor = user32.func('void * __stdcall GetAncestor(void *hwnd, uint32 flags)');
const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(void *hwnd, str16 buf, int max)');
const GetWindowTextLengthW = user32.func('int __stdcall GetWindowTextLengthW(void *hwnd)');

const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(void *hwnd, intptr_t lParam)');
const EnumWindows = user32.func('EnumWindows', 'bool', [koffi.pointer(EnumWindowsProc), 'intptr_t']);

const CreateRoundRectRgn = gdi32.func('void * __stdcall CreateRoundRectRgn(int l, int t, int r, int b, int w, int h)');
const SetWindowRgn = user32.func('int __stdcall SetWindowRgn(void *hwnd, void *hrgn, bool redraw)');
const CreateSolidBrush = gdi32.func('void * __stdcall CreateSolidBrush(uint32 color)');
const SetBkMode = gdi32.func('int __stdcall SetBkMode(void *hdc, int mode)');
const SetTextColor = gdi32.func('int __stdcall SetTextColor(void *hdc, uint32 color)');
const CreateFontW = gdi32.func('void * __stdcall CreateFontW(int h, int w, int esc, int orient, int weight, uint32 italic, uint32 underline, uint32 strike, uint32 charset, uint32 outPrec, uint32 clipPrec, uint32 quality, uint32 pitch, str16 face)');
const SelectObject = gdi32.func('void * __stdcall SelectObject(void *hdc, void *obj)');
const DrawTextW = user32.func('int __stdcall DrawTextW(void *hdc, str16 text, int len, _Inout_ HUD_RECT *rc, uint32 flags)');

const WS_POPUP = 0x80000000;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_TOPMOST = 0x00000008;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_NOACTIVATE = 0x08000000;
const WS_EX_TRANSPARENT = 0x00000020;
const LWA_ALPHA = 0x2;
const LWA_COLORKEY = 0x1;
const SW_HIDE = 0;
const SW_SHOWNA = 8;
const WM_PAINT = 0x000F;
const WM_ERASEBKGND = 0x0014;
const PM_REMOVE = 0x0001;
const SM_CXSCREEN = 0;
const GA_ROOT = 2;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOZORDER = 0x0004;
const SWP_SHOWWINDOW = 0x0040;
const DT_CENTER = 0x0001, DT_VCENTER = 0x0004, DT_SINGLELINE = 0x0020, DT_NOPREFIX = 0x2000;

let hwnd = null;      // 横条
let fwnd = null;      // 蓝边
let text = '';
let alpha = 0;
let visible = false;
let idleTimer = null;
let fadeTimer = null;
let barBrush = null;
let keyBrush = null;
let frameBrush = null;
let font = null;

let target = null;    // 正在陪着的窗口
let frameVisible = false;
let frameHideTimer = null;

// ── 窗口过程 ────────────────────────────────────────────────
// 两只窗口各用一个窗口过程：句柄没法在 JS 里可靠比较（koffi 传回来是不透明对象），
// 靠「哪个 proc 收到消息」来分辨，比 h === fwnd 靠谱。
function makeProc(isFrame) {
  return koffi.register((h, msg, wp, lp) => {
    if (msg === WM_PAINT) {
      const ps = {};
      const hdc = BeginPaint(h, ps);
      if (hdc) {
        const rc = {};
        GetClientRect(h, rc);
        if (isFrame) {
          FillRect(hdc, rc, keyBrush);
          const w = rc.right, ht = rc.bottom;
          const top = { left: 0, top: 0, right: w, bottom: BORDER };
          const bot = { left: 0, top: ht - BORDER, right: w, bottom: ht };
          const lft = { left: 0, top: 0, right: BORDER, bottom: ht };
          const rgt = { left: w - BORDER, top: 0, right: w, bottom: ht };
          FillRect(hdc, top, frameBrush);
          FillRect(hdc, bot, frameBrush);
          FillRect(hdc, lft, frameBrush);
          FillRect(hdc, rgt, frameBrush);
        } else {
          FillRect(hdc, rc, barBrush);
          SetBkMode(hdc, 1);
          SetTextColor(hdc, 0x00ffffff);
          const old = SelectObject(hdc, font);
          const box = { left: 0, top: 0, right: rc.right, bottom: rc.bottom };
          DrawTextW(hdc, text || '', -1, box, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
          SelectObject(hdc, old);
        }
        EndPaint(h, ps);
      }
      return 0;
    }
    if (msg === WM_ERASEBKGND) return 1;
    return DefWindowProcW(h, msg, wp, lp);
  }, koffi.pointer(WNDPROC));
}

const procBar = makeProc(false);
const procFrame = makeProc(true);

const cls = {
  style: 0, lpfnWndProc: null, cbClsExtra: 0, cbWndExtra: 0,
  hInstance: null, hIcon: null, hCursor: null, hbrBackground: null,
  lpszMenuName: null, lpszClassName: 'DshCuaHud',
};
const clsFrame = Object.assign({}, cls, { lpfnWndProc: procFrame, lpszClassName: 'DshCuaFrame' });

function createWindows() {
  barBrush = CreateSolidBrush(BLUE);
  keyBrush = CreateSolidBrush(KEYCOLOR);
  frameBrush = CreateSolidBrush(BLUE);
  font = CreateFontW(22, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, 'Microsoft YaHei UI');
  RegisterClassW(Object.assign({}, cls, { lpfnWndProc: procBar }));
  RegisterClassW(clsFrame);

  const screenW = GetSystemMetrics(SM_CXSCREEN) || 1920;
  const x = Math.max(0, Math.round((screenW - W) / 2));
  hwnd = CreateWindowExW(
    WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
    'DshCuaHud', 'dsh-cua', WS_POPUP, x, 10, W, H, null, null, null, null,
  );
  if (!hwnd) { console.error('HUD_CREATE_FAILED'); process.exit(3); }
  SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
  const rgn = CreateRoundRectRgn(0, 0, W + 1, H + 1, 20, 20);
  SetWindowRgn(hwnd, rgn, false);

  fwnd = CreateWindowExW(
    WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
    'DshCuaFrame', 'dsh-cua-frame', WS_POPUP, 0, 0, 10, 10, null, null, null, null,
  );
  SetLayeredWindowAttributes(fwnd, KEYCOLOR, 255, LWA_COLORKEY);
}

function pump() {
  const msg = {};
  let guard = 0;
  while (guard++ < 200 && PeekMessageW(msg, null, 0, 0, PM_REMOVE)) {
    TranslateMessage(msg);
    DispatchMessageW(msg);
  }
}

// ── 横条 ────────────────────────────────────────────────────
function stopFade() {
  if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = null; }
}

function show(t) {
  text = String(t || '');
  stopFade();
  if (!visible) { ShowWindow(hwnd, SW_SHOWNA); visible = true; }
  alpha = ALPHA_ON;
  SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
  InvalidateRect(hwnd, null, true);
  UpdateWindow(hwnd);
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(hide, IDLE_MS);
}

function hide() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  hideFrame();
  stopFade();
  fadeTimer = setInterval(() => {
    alpha -= 40;
    if (alpha <= 0) {
      stopFade(); alpha = 0;
      SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
      if (visible) { ShowWindow(hwnd, SW_HIDE); visible = false; }
      return;
    }
    SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
  }, 40);
}

// ── 蓝边 ────────────────────────────────────────────────────
function hideFrame() {
  if (frameHideTimer) { clearTimeout(frameHideTimer); frameHideTimer = null; }
  target = null;
  if (frameVisible) { ShowWindow(fwnd, SW_HIDE); frameVisible = false; }
}

function frameRect(x, y, w, h) {
  target = null; // 静态框，不跟随
  SetWindowPos(fwnd, null, Math.round(x), Math.round(y), Math.max(1, Math.round(w)), Math.max(1, Math.round(h)), SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW);
  if (!frameVisible) { ShowWindow(fwnd, SW_SHOWNA); frameVisible = true; }
  InvalidateRect(fwnd, null, true);
  UpdateWindow(fwnd);
  if (frameHideTimer) clearTimeout(frameHideTimer);
  frameHideTimer = setTimeout(hideFrame, IDLE_MS + 1500);
}

function frameByPoint(px, py) {
  const h = WindowFromPoint({ x: Math.round(px), y: Math.round(py) });
  const root = h ? GetAncestor(h, GA_ROOT) : null;
  if (!root) return false;
  target = root;
  positionFrame();
  return true;
}

function frameByTitle(frag) {
  const want = String(frag || '').toLowerCase();
  if (!want) return false;
  let found = null;
  const cb = koffi.register((h) => {
    if (!IsWindowVisible(h)) return true;
    const len = GetWindowTextLengthW(h);
    if (len <= 0 || len > 512) return true;
    const buf = Buffer.alloc((len + 2) * 2);
    GetWindowTextW(h, buf, len + 1);
    const s = buf.toString('utf16le').replace(/\0+$/, '');
    if (s && s.toLowerCase().includes(want)) { found = h; return false; }
    return true;
  }, koffi.pointer(EnumWindowsProc));
  try { EnumWindows(cb, 0); } catch { /* 枚举失败就当没找到 */ }
  if (!found) return false;
  target = found;
  positionFrame();
  return true;
}

function positionFrame() {
  if (!target || !IsWindow(target)) { hideFrame(); return; }
  const rc = {};
  if (!GetWindowRect(target, rc)) { hideFrame(); return; }
  const w = Math.max(1, rc.right - rc.left);
  const h = Math.max(1, rc.bottom - rc.top);
  SetWindowPos(fwnd, null, rc.left, rc.top, w, h, SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW);
  if (!frameVisible) { ShowWindow(fwnd, SW_SHOWNA); frameVisible = true; }
  InvalidateRect(fwnd, null, true);
  UpdateWindow(fwnd);
  if (frameHideTimer) clearTimeout(frameHideTimer);
  frameHideTimer = setTimeout(hideFrame, IDLE_MS + 1500);
}

setInterval(() => {
  if (!target) return;
  if (!IsWindow(target)) { hideFrame(); return; }
  positionFrame();
}, 120);

// ── 控制口 ──────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    try {
      const j = body ? JSON.parse(body) : {};
      if (req.url === '/say') {
        show(j.text || '');
      } else if (req.url === '/frame') {
        let ok = false;
        if (Array.isArray(j.rect) && j.rect.length >= 4) {
          frameRect(j.rect[0], j.rect[1], j.rect[2], j.rect[3]); ok = true;
        } else if (typeof j.x === 'number' && typeof j.y === 'number') {
          ok = frameByPoint(j.x, j.y);
        } else if (j.title) {
          ok = frameByTitle(j.title);
        }
        if (!ok) hideFrame();
      } else if (req.url === '/hide') {
        hide();
      } else if (req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, visible, text, frame: frameVisible }));
        return;
      }
      res.writeHead(204); res.end();
    } catch (e) {
      res.writeHead(400); res.end(String(e && e.message));
    }
  });
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') process.exit(0);
  process.exit(2);
});

createWindows();
setInterval(pump, 16);
server.listen(PORT, '127.0.0.1', () => {
  console.log('HUD_READY ' + PORT);
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
