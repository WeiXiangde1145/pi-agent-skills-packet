#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
tag.py —— 给纯文本模型看二次元图（WD14 / Danbooru tagger，全离线）。

输出的是 Danbooru 标签，不是自然语言描述。
被 lib/vision.mjs 以子进程方式调用，stdout 只准出现 JSON。

为什么是 tagger 不是 VLM：
    4GB 内存上跑 Qwen2-VL-2B 光是编码一张 5120x2880 的图就要 7 分钟。
    WD14 是 300MB 的判别式模型，单张 3 秒，输出比通用 VLM 更准更细。
    代价是它只会吐标签，不会说人话 —— 对 OC 图来说反而正好。
"""
import sys, os, json, csv, time, argparse

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
os.environ.setdefault("OMP_NUM_THREADS", "2")

DEFAULT_DIR = os.path.expanduser(os.path.join("~", ".pi", "agent", "models", "wd14"))
SIZE = 448
CAT = {0: "general", 4: "character", 9: "rating"}

_SESS = None
_TAGS = None


def load(model_dir):
    global _SESS, _TAGS
    if _SESS is not None:
        return _SESS, _TAGS

    import onnxruntime as ort

    model = os.path.join(model_dir, "model.onnx")
    tags_csv = os.path.join(model_dir, "selected_tags.csv")
    for p in (model, tags_csv):
        if not os.path.exists(p):
            raise SystemExit(json.dumps(
                {"ok": False, "error": f"模型文件不在: {p}（跑 install.bat 或 npm run install:vision 装）"},
                ensure_ascii=False))

    so = ort.SessionOptions()
    so.intra_op_num_threads = 2
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    _SESS = ort.InferenceSession(model, so, providers=["CPUExecutionProvider"])

    tags = []
    with open(tags_csv, encoding="utf-8") as f:
        for row in csv.DictReader(f):
            tags.append((row["name"], int(row["category"])))
    _TAGS = tags
    return _SESS, _TAGS


def prep(path):
    """RGBA 铺白底 → 正方形白边 → 448x448 → NHWC float32 (0~255)"""
    import cv2, numpy as np

    buf = np.fromfile(path, dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_UNCHANGED) if buf.size else None
    if img is None:
        return None

    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    if img.shape[2] == 4:
        a = img[:, :, 3:4].astype(np.float32) / 255.0
        rgb = img[:, :, :3].astype(np.float32)
        img = (rgb * a + 255.0 * (1 - a)).astype(np.uint8)

    h, w = img.shape[:2]
    side = max(h, w)
    top, left = (side - h) // 2, (side - w) // 2
    canvas = np.full((side, side, 3), 255, dtype=np.uint8)
    canvas[top:top + h, left:left + w] = img
    img = cv2.resize(canvas, (SIZE, SIZE), interpolation=cv2.INTER_AREA)
    return img.astype(np.float32)[None, :, :, :]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--path", required=True)
    ap.add_argument("-t", "--threshold", type=float, default=0.35)
    ap.add_argument("--top", type=int, default=0)
    ap.add_argument("--model-dir", default=os.environ.get("WD14_DIR", DEFAULT_DIR))
    a = ap.parse_args()

    if not os.path.exists(a.path):
        print(json.dumps({"ok": False, "error": f"找不到文件: {a.path}"}, ensure_ascii=False))
        return

    import numpy as np

    t0 = time.time()
    try:
        sess, tags = load(a.model_dir)
    except SystemExit as e:
        print(str(e))
        return
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"载入模型失败: {e}"}, ensure_ascii=False))
        return

    x = prep(a.path)
    if x is None:
        print(json.dumps({"ok": False, "error": f"读不了这张图: {a.path}"}, ensure_ascii=False))
        return

    try:
        inp = sess.get_inputs()[0].name
        scores = sess.run(None, {inp: x})[0][0]
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"推理失败: {e}"}, ensure_ascii=False))
        return

    if float(scores.min()) < 0 or float(scores.max()) > 1:
        scores = 1.0 / (1.0 + np.exp(-scores))

    picked = []
    for (name, cat), s in zip(tags, scores):
        s = float(s)
        if s < a.threshold:
            continue
        picked.append({"tag": name, "score": round(s, 4), "cat": CAT.get(cat, "other")})

    picked.sort(key=lambda r: -r["score"])
    if a.top:
        picked = picked[:a.top]

    print(json.dumps({
        "ok": True,
        "file": os.path.abspath(a.path),
        "sec": round(time.time() - t0, 2),
        "count": len(picked),
        "rating": [r["tag"] for r in picked if r["cat"] == "rating"],
        "character": [r["tag"] for r in picked if r["cat"] == "character"],
        "general": [[r["tag"], r["score"]] for r in picked if r["cat"] == "general"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
