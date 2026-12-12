#!/usr/bin/env python3
"""
login_helper.py —— B 站扫码登录的进程外帮手。

为什么要有这个文件：
  bilibili_api 的 QrCodeLogin 是个**有状态的 Python 对象**，二维码和轮询必须
  在同一个进程里完成。Pi 扩展是 TypeScript，没法直接持有它，所以要拉一个
  Python 子进程，用 stdout 一行一个 JSON 跟扩展对话。

协议（一行一个 JSON，扩展逐行读）：
  扩展不需要写 stdin，只跑起来就行。

  {"event":"qr",      "terminal":"…", "plain":"…", "url":"…", "file":"…"}
  {"event":"scanned"}                  用户已扫码，等他点确认
  {"event":"done",    "username":"…", "uid":…, "file":"…"}
  {"event":"timeout"}
  {"event":"already_logged_in", "uid":"…", "file":"…"}
  {"event":"error",   "message":"…"}

  `terminal` 是 bilibili_api 原样给的（带 ANSI 底色），
  `plain` 是转好的纯文本版（██ 当白块、两空格当黑块），给 TUI 用 ——
  带 ANSI 的串进自定义组件会让宽度算错。

退出码：0 成功 / 2 超时 / 1 出错
"""

from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path

# Windows 上默认可能是 GBK，中文和二维码方块字符都会炸
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HOME = Path.home()
CRED_FILE = HOME / ".dsh" / "bili-duty" / "bili_credential.json"
QR_FILE = HOME / ".dsh" / "bili-duty" / "qrcode_login.png"

# 二维码 180 秒有效，留点余量
DEADLINE_SEC = 180
POLL_INTERVAL_SEC = 1.5

_WHITE_CELL = re.compile(r"\x1b\[[0-9;]*47m  ")
_BLACK_CELL = re.compile(r"\x1b\[[0-9;]*40m  ")
_ANY_ESC = re.compile(r"\x1b\[[0-9;]*m")
_CELL_RE = re.compile(r"\x1b\[[0-9;]*4(7|0)m  ")


def to_plain(terminal: str) -> str:
    """把 bilibili_api 的 ANSI 二维码转成纯文本版（宽度不减，留作备用）。"""
    if not terminal:
        return ""
    out = []
    for line in terminal.split("\n"):
        line = _WHITE_CELL.sub("██", line)
        line = _BLACK_CELL.sub("  ", line)
        line = _ANY_ESC.sub("", line)
        if line.strip() == "" and out:
            continue
        out.append(line)
    return "\n".join(out)


def to_compact(terminal: str) -> str:
    """压成半高版本：一行字符代表原来的两行模块。

    原版每个模块占 2 列 × 1 行，33 模块的码出来就是 66 列；
    bilibili 这个码模块更多，实测能到 100 列宽 —— 80 列的终端一折行，
    二维码就散架扫不出来了。

    这里把上下两行合成一行，用 █ ▀ ▄ 和空格表示四种组合，
    宽度变成模块数、高度减半，50×25 左右，常见终端都放得下。
    """
    if not terminal:
        return ""

    # 先解析成布尔矩阵：True = 二维码的深色模块
    rows: list[list[bool]] = []
    for line in terminal.split("\n"):
        cells = _CELL_RE.findall(line)
        if not cells:
            continue
        # 47 = 白底，对应二维码的深色模块
        rows.append([c == "7" for c in cells])

    if not rows:
        return ""

    width = max(len(r) for r in rows)
    for r in rows:
        r.extend([False] * (width - len(r)))

    out = []
    for y in range(0, len(rows), 2):
        top = rows[y]
        bottom = rows[y + 1] if y + 1 < len(rows) else [False] * width
        line = []
        for x in range(width):
            t, b = top[x], bottom[x]
            if t and b:
                line.append("█")
            elif t:
                line.append("▀")
            elif b:
                line.append("▄")
            else:
                line.append(" ")
        out.append("".join(line))
    return "\n".join(out)


def emit(**payload) -> None:
    """往 stdout 写一条事件，立刻 flush，别让扩展等着。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_existing_credential() -> dict | None:
    """已经登录过就直接返回，避免用户白扫一次。"""
    if not CRED_FILE.exists():
        return None
    try:
        data = json.loads(CRED_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(data, dict) and data.get("sessdata"):
        return data
    return None


def save_credential(cred) -> None:
    CRED_FILE.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "sessdata": getattr(cred, "sessdata", "") or "",
        "bili_jct": getattr(cred, "bili_jct", "") or "",
        "buvid3": getattr(cred, "buvid3", "") or "",
        "dedeuserid": getattr(cred, "dedeuserid", "") or "",
    }
    tmp = CRED_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(CRED_FILE)  # 原子替换：写一半被打断也不会留下坏文件


def main() -> int:
    try:
        from bilibili_api.login_v2 import QrCodeLogin, QrCodeLoginEvents
    except Exception as e:  # noqa: BLE001
        emit(event="error", message=f"导入 bilibili_api 失败：{type(e).__name__}: {e}")
        return 1

    existing = load_existing_credential()
    if existing:
        emit(
            event="already_logged_in",
            uid=existing.get("dedeuserid", ""),
            file=str(CRED_FILE),
        )
        return 0

    try:
        qr = QrCodeLogin()
        # generate_qrcode 是同步的；万一将来变成 async，这里兜一下
        generated = qr.generate_qrcode()
        if hasattr(generated, "__await__"):
            import asyncio

            asyncio.run(generated)
    except Exception as e:  # noqa: BLE001
        emit(event="error", message=f"生成二维码失败：{type(e).__name__}: {e}")
        return 1

    terminal = ""
    try:
        terminal = qr.get_qrcode_terminal() or ""
    except Exception:
        terminal = ""

    url = ""
    try:
        url = getattr(qr, "_QrCodeLogin__qr_link", "") or ""
    except Exception:
        url = ""

    # 顺手存一份 PNG，终端扫码不方便时用户可以自己打开
    try:
        pic = qr.get_qrcode_picture()
        QR_FILE.parent.mkdir(parents=True, exist_ok=True)
        QR_FILE.write_bytes(pic.content)
    except Exception:
        pass

    emit(
        event="qr",
        terminal=terminal,
        plain=to_plain(terminal),
        compact=to_compact(terminal),
        url=url,
        file=str(QR_FILE),
    )

    started = time.time()
    scanned_notified = False

    while True:
        if time.time() - started > DEADLINE_SEC:
            emit(event="timeout")
            return 2

        try:
            state = qr.check_state()
            if hasattr(state, "__await__"):
                import asyncio

                state = asyncio.run(state)
        except Exception as e:  # noqa: BLE001
            emit(event="error", message=f"轮询出错：{type(e).__name__}: {e}")
            return 1

        # SCAN  = 还等着人扫（初始状态就是这个，不用报）
        # CONF  = 扫过了，等他点「确认登录」
        # DONE  = 登录完成
        if state == QrCodeLoginEvents.CONF and not scanned_notified:
            emit(event="scanned")
            scanned_notified = True

        elif state == QrCodeLoginEvents.DONE:
            try:
                cred = qr.get_credential()
            except Exception as e:  # noqa: BLE001
                emit(event="error", message=f"取凭证失败：{type(e).__name__}: {e}")
                return 1
            save_credential(cred)

            # 拿昵称纯属好看，失败不影响登录结果
            username = ""
            uid = getattr(cred, "dedeuserid", "") or ""
            try:
                import asyncio

                from bilibili_api import user

                info = asyncio.run(user.User(int(uid)).get_self_info())
                username = info.get("name", "") or ""
            except Exception:
                pass

            emit(event="done", username=username, uid=uid, file=str(CRED_FILE))
            return 0

        elif state == QrCodeLoginEvents.TIMEOUT:
            emit(event="timeout")
            return 2

        time.sleep(POLL_INTERVAL_SEC)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
