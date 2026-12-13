/**
 * test/render-test.mjs —— 不开终端，验证「事件 → 帧」这条链路。
 *
 * 把 mock 的事件按时间喂给 ViewState，在若干时间点截一帧，
 * 剥掉颜色码打印出来。肉眼扫一遍就知道状态行、思考折叠、工具卡片对不对。
 *
 *   node test/render-test.mjs           # 正常速度，约 5 秒
 *   node test/render-test.mjs --fast    # 加速 4 倍
 */
import { ViewState } from '../lib/state.mjs'
import { buildFrame } from '../lib/layout.mjs'
import { startMock } from '../mock/mock-pi.mjs'
import { strWidth } from '../lib/render.mjs'

const fast = process.argv.includes('--fast')
const speed = fast ? 4 : 1

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')
/** 按显示宽度右补空格，中文才对齐。 */
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - strWidth(s)))
const COLS = 72
const ROWS = 20

const state = new ViewState()

const mock = startMock({
  speed,
  onRecord: (rec) => {
    if (rec.type === 'response') return
    state.handle(rec)
  },
})

let frameNo = 0
function snap(label) {
  const { frame } = buildFrame({
    state, cols: COLS, rows: ROWS, input: '', cursor: 0,
    hint: '', hintUntil: 0, spinIdx: ++frameNo,
  })
  console.log(`\n=========== ${label} ===========`)
  for (const line of frame) {
    console.log('|' + pad(strip(line), COLS - 1) + '|')
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms / speed))

async function main() {
  state.model = 'mock/model-1'
  state.thinkingLevel = 'medium'

  await mock.send({ type: 'prompt', message: 'pi-dsh-bridge 里的 purge 还有用吗？' })

  await wait(600)
  snap('① 思考中：状态应「思考中」，思考块展开')

  await wait(1100)
  snap('② 思考结束、正文流出：思考块应已自动折叠成一行')

  await wait(800)
  snap('③ 工具执行中：应显示 * bash …')

  await wait(1000)
  snap('④ 工具完成：应显示 + bash [ok …]，状态回空闲')

  await wait(400)   // 等这一轮彻底收尾，再看折叠切换
  state.toggleAllThinking()
  snap('⑤ Ctrl+T 展开全部思考')

  state.toggleAllThinking()
  snap('⑥ 再按一次收起')

  await mock.send({ type: 'prompt', message: '再来一次，这次中途打断' })
  await wait(500)
  mock.fire({ type: 'abort' })
  await wait(120)
  snap('⑦ 中断后：状态应「已中断」，思考块收起且不带省略号')

  await mock.stop()
  console.log('\n完成。')
  process.exit(0)
}

main()
