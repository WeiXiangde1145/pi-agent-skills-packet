#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
see.py —— 给纯文本模型读图里的字（RapidOCR / PP-OCRv6，全离线）。

被 lib/vision.mjs 以子进程方式调用，stdout 只准出现 JSON。

用法：
    python see.py --path 图.png [--json] [--max 1600] [--crop x,y,w,h]

为什么用子进程而不是常驻：
    4GB 内存的机器上，OCR 引擎峰值约 400MB。常驻会一直占着，
    而进程退出后内存立刻还给系统。冷启动 0.03s（模型懒加载），
    这笔账划得来。
"""
import sys, os, json, time, argparse

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

PARAMS = {
    "Global.log_level": "error",
    "Global.text_score": 0.5,
    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
}

_ENGINE = None


def get_engine():
    global _ENGINE
    if _ENGINE is None:
        from rapidocr import RapidOCR
        _ENGINE = RapidOCR(params=PARAMS)
    return _ENGINE


def imread_any(path):
    """cv2.imread 在 Windows 上不认非 ASCII 路径，走 fromfile + imdecode。"""
    import cv2, numpy as np
    buf = np.fromfile(path, dtype=np.uint8)
    if buf.size == 0:
        return None
    return cv2.imdecode(buf, cv2.IMREAD_COLOR)


def reading_order(rows):
    """按 y 分行、行内按 x 排，还原人读的顺序。"""
    if not rows:
        return []
    rows = sorted(rows, key=lambda r: (r["y"], r["x"]))
    heights = sorted(r["y2"] - r["y"] for r in rows)
    line_h = heights[len(heights) // 2] or 12
    lines, cur, cur_y = [], [], None
    for r in rows:
        cy = (r["y"] + r["y2"]) / 2
        if cur_y is None or abs(cy - cur_y) <= line_h * 0.6:
            cur.append(r)
            cur_y = cy if cur_y is None else cy
        else:
            lines.append(sorted(cur, key=lambda r: r["x"]))
            cur, cur_y = [r], cy
    if cur:
        lines.append(sorted(cur, key=lambda r: r["x"]))
    return lines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--path", required=True)
    ap.add_argument("--max", type=int, default=1600)
    ap.add_argument("--crop", default=None, help="x,y,w,h")
    ap.add_argument("--min-score", type=float, default=0.0)
    a = ap.parse_args()

    import cv2

    if not os.path.exists(a.path):
        print(json.dumps({"ok": False, "error": f"找不到文件: {a.path}"}, ensure_ascii=False))
        return

    img = imread_any(a.path)
    if img is None:
        print(json.dumps({"ok": False, "error": f"读不了这张图: {a.path}"}, ensure_ascii=False))
        return

    h, w = img.shape[:2]
    crop = None
    if a.crop:
        try:
            cx, cy, cw, ch = (int(v) for v in a.crop.split(","))
            cx, cy = max(0, cx), max(0, cy)
            cw, ch = min(cw, w - cx), min(ch, h - cy)
            if cw > 0 and ch > 0:
                img = img[cy:cy + ch, cx:cx + cw]
                crop = [cx, cy, cw, ch]
                h, w = img.shape[:2]
        except ValueError:
            print(json.dumps({"ok": False, "error": f"--crop 格式要是 x,y,w,h，收到: {a.crop}"}, ensure_ascii=False))
            return

    if max(h, w) > a.max:
        s = a.max / max(h, w)
        img = cv2.resize(img, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA)

    t0 = time.time()
    try:
        res = get_engine()(img)
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"OCR 失败: {e}"}, ensure_ascii=False))
        return
    cost = time.time() - t0

    rows = []
    if res is not None and getattr(res, "txts", None) is not None:
        for box, txt, score in zip(res.boxes, res.txts, res.scores):
            if float(score) < a.min_score:
                continue
            xs = [float(p[0]) for p in box]
            ys = [float(p[1]) for p in box]
            rows.append({
                "text": txt,
                "x": int(min(xs) + (crop[0] if crop else 0)),
                "y": int(min(ys) + (crop[1] if crop else 0)),
                "x2": int(max(xs) + (crop[0] if crop else 0)),
                "y2": int(max(ys) + (crop[1] if crop else 0)),
                "score": round(float(score), 4),
            })

    lines = [[r["text"] for r in ln] for ln in reading_order(rows)]
    print(json.dumps({
        "ok": True,
        "file": os.path.abspath(a.path),
        "size": [w, h],
        "crop": crop,
        "sec": round(cost, 2),
        "count": len(rows),
        "lines": ["  ".join(x) for x in lines],
        "boxes": rows,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
