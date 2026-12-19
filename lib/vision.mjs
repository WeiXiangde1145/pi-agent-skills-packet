// ─────────────────────────────────────────────────────────────────────────────
// vision —— 给纯文本模型装眼睛（读字 / 看二次元图）
//
// 两个工具，两条完全不同的路子：
//   see_image   OCR（RapidOCR / PP-OCRv6）—— 读出图里的字，离线，400MB 峰值
//   tag_image   WD14 tagger（Danbooru）—— 认出二次元人物特征，离线，1.2GB 峰值
//
// 为什么走 python 子进程而不是纯 node：
//   这两样都是 python 生态的模型，node 侧没有对等物。
//   子进程还有个好处 —— 模型载入的内存会随进程退出还给系统，
//   在 4GB 的机器上这比「常驻快一点」重要得多。
//
// 为什么不做成 VLM（能说人话的那种）：
//   实测过。Qwen2-VL-2B 在 4GB / 纯 CPU 上编码一张 5120x2880 的图要 7 分 44 秒。
//   这个坑踩过就不要再回头了。
// ─────────────────────────────────────────────────────────────────────────────

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HERE = import.meta.dirname
const SCRIPTS = {
  see: path.join(HERE, 'vision', 'see.py'),
  tag: path.join(HERE, 'vision', 'tag.py'),
}

/** 装依赖的目标：install.mjs --vision 会建这个 venv。 */
export const VENV_DIR = path.join(os.homedir(), '.pi', 'agent', 'vision-venv')
export const WD14_DIR = process.env.WD14_DIR || path.join(os.homedir(), '.pi', 'agent', 'models', 'wd14')

const CANDIDATES = process.platform === 'win32'
  ? [
      process.env.PI_VISION_PYTHON,
      path.join(VENV_DIR, 'Scripts', 'python.exe'),
      'python',
      'python3',
    ].filter(Boolean)
  : [
      process.env.PI_VISION_PYTHON,
      path.join(VENV_DIR, 'bin', 'python'),
      'python3',
      'python',
    ].filter(Boolean)

let CACHED_PY = null

/** 能真正 `import rapidocr` 的那个 python 才算数，光有 python 不算。 */
function probePython() {
  if (CACHED_PY) return CACHED_PY
  for (const exe of CANDIDATES) {
    const isPath = exe.includes(path.sep)
    if (isPath && !existsSync(exe)) continue
    const r = spawnSync(exe, ['-c', 'import rapidocr, onnxruntime, cv2, numpy; print("ok")'], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    })
    if (r.status === 0 && (r.stdout || '').includes('ok')) {
      CACHED_PY = exe
      return exe
    }
  }
  CACHED_PY = null
  return null
}

function pythonHint() {
  const tried = CANDIDATES.map((c) => (c.includes(path.sep) ? c : `(PATH) ${c}`))
  return (
    '没找到能用的 Python 环境（缺 rapidocr / onnxruntime / opencv / numpy）。\n' +
    '跑一遍安装脚本，或者在仓库目录执行：\n' +
    '    node install.mjs --vision\n\n' +
    `试过这些解释器：\n  ${tried.join('\n  ')}\n` +
    `venv 期望位置：${VENV_DIR}\n` +
    '也可以用 PI_VISION_PYTHON 指定一个现成的 python.exe。'
  )
}

/**
 * 跑一个 vision 脚本，拿回它的 JSON。
 * @returns {Promise<{ok:true,data:object}|{ok:false,error:string}>}
 */
function runScript(which, args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const py = probePython()
    if (!py) return resolve({ ok: false, error: pythonHint() })

    const script = SCRIPTS[which]
    if (!existsSync(script)) {
      return resolve({ ok: false, error: `脚本不在: ${script}` })
    }

    const child = spawn(py, [script, ...args], { windowsHide: true })
    let out = ''
    let err = ''
    let done = false

    const timer = setTimeout(() => {
      if (!done) {
        done = true
        try { child.kill() } catch {}
        resolve({ ok: false, error: `超时（${Math.round(timeoutMs / 1000)}s）。大图可以加 maxSide 或 crop 缩小范围。` })
      }
    }, timeoutMs)

    child.stdout.on('data', (b) => { out += b.toString('utf8') })
    child.stderr.on('data', (b) => { err += b.toString('utf8') })

    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ok: false, error: `起不来子进程: ${e.message}` })
    })

    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const text = out.trim()
      if (!text) {
        return resolve({ ok: false, error: `脚本没吐 JSON（code ${code}）\n${err.slice(-800)}` })
      }
      try {
        const data = JSON.parse(text.split('\n').pop())
        if (!data.ok) return resolve({ ok: false, error: data.error || '未知错误' })
        resolve({ ok: true, data })
      } catch {
        resolve({ ok: false, error: `JSON 解析失败（code ${code}）\n${text.slice(-800)}\n${err.slice(-400)}` })
      }
    })
  })
}

const str = (description) => ({ type: 'string', description })

// ─────────────────────────────────────────────────────────────────────────────
// 工具
// ─────────────────────────────────────────────────────────────────────────────

export function createVisionTools() {
  return [
    {
      name: 'see_image',
      description:
        '读出图片里的**文字**（OCR，全离线，中英文）。屏幕截图、报错信息、文档、游戏提示都行。' +
        '输出按阅读顺序排好的行；json=true 时还返回每行的像素坐标和置信度，' +
        '那些坐标可以直接喂给 cua_click 去点击（同一套坐标系）。' +
        '注意：它对人物图、风景图输出空 —— 它只认字，不懂画面。置信度低于 0.7 的多半是图标误检。',
      inputSchema: {
        type: 'object',
        properties: {
          path: str('图片路径（支持中文路径和 png/jpg/webp/bmp）'),
          json: { type: 'boolean', description: 'true 时返回带坐标的 JSON；默认返回纯文本行' },
          maxSide: { type: 'number', description: '长边上限，默认 1600。缩小可以省时间，但小字会丢' },
          crop: str('只识别某块区域，格式 "x,y,w,h"。配合 cua_zoom 看小字时很有用'),
          minScore: { type: 'number', description: '过滤掉置信度低于此值的结果，默认 0。设 0.7 可以滤掉图标误检' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      async run(a) {
        if (!a.path) return { ok: false, text: '缺 path' }
        const args = ['--path', a.path]
        if (a.maxSide) args.push('--max', String(Math.round(a.maxSide)))
        if (a.crop) args.push('--crop', a.crop)
        if (a.minScore) args.push('--min-score', String(a.minScore))

        const r = await runScript('see', args)
        if (!r.ok) return r
        const d = r.data

        if (a.json) {
          return {
            ok: true,
            text: JSON.stringify({
              file: d.file,
              size: d.size,
              sec: d.sec,
              count: d.count,
              boxes: d.boxes,
            }, null, 2),
          }
        }

        if (!d.count) {
          return {
            ok: true,
            text: `${path.basename(d.file)} 里没识别到文字（${d.sec}s）。\n` +
              '如果是人物图/风景图，这就是正常结果 —— see_image 只认字。' +
              '想认二次元人物特征用 tag_image。',
          }
        }

        const head = `${path.basename(d.file)}  ${d.size[0]}x${d.size[1]}  ${d.sec}s  ${d.count} 行`
        return { ok: true, text: head + '\n\n' + d.lines.join('\n') }
      },
    },

    {
      name: 'tag_image',
      description:
        '认出**二次元/2D 人物图**里有什么（WD14 tagger，Danbooru 9083 标签，全离线）。' +
        '输出 booru 风格标签：角色名、发色瞳色、服装、姿态、场景、分级。' +
        '对原创角色（OC）只给特征标签不给名字 —— 这正好能当画图 prompt 用。' +
        '只适用于动漫/插画风；真人照片、风景图、文字截图都不对口。',
      inputSchema: {
        type: 'object',
        properties: {
          path: str('图片路径'),
          threshold: { type: 'number', description: '标签置信度门槛，默认 0.35；降到 0.25 收更多、调到 0.5 更保守' },
          top: { type: 'number', description: '只返回置信度最高的前 N 个标签，默认 0（不限）' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      async run(a) {
        if (!a.path) return { ok: false, text: '缺 path' }
        const args = ['--path', a.path]
        if (a.threshold) args.push('--threshold', String(a.threshold))
        if (a.top) args.push('--top', String(Math.round(a.top)))

        // 这个模型峰值 1.2GB，比 OCR 慢也重，给足超时
        const r = await runScript('tag', args, 240000)
        if (!r.ok) return r
        const d = r.data

        const out = [`${path.basename(d.file)}  ${d.sec}s  ${d.count} tags`]
        if (d.rating?.length) out.push('', 'rating    : ' + d.rating.join(', '))
        if (d.character?.length) out.push('character : ' + d.character.join(', '))
        if (d.general?.length) {
          out.push('', 'general   :')
          for (const [t, s] of d.general) out.push(`   ${s.toFixed(3).padStart(6)}  ${t}`)
        }
        out.push('', '（这些标签可以直接当 Stable Diffusion / NovelAI 的正面 prompt）')
        return { ok: true, text: out.join('\n') }
      },
    },
  ]
}

/** install.mjs 用：报告当前能不能用、缺什么。 */
export function describeVision() {
  const py = probePython()
  const hasModel = existsSync(path.join(WD14_DIR, 'model.onnx')) &&
    existsSync(path.join(WD14_DIR, 'selected_tags.csv'))
  return { python: py, venv: VENV_DIR, modelDir: WD14_DIR, hasModel }
}
