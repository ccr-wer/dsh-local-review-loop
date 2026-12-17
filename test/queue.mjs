/**
 * Offline tests for the per-engine serial queue — the shape borrowed from
 * ComfyUI's PromptQueue: one task at a time, the rest waiting in order.
 *
 *   node test/queue.mjs
 */
import { createQueue } from '../src/queue.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// --- 串行 ----
{
  const queue = createQueue()
  const order = []
  let overlap = 0
  let peak = 0

  const job = id => queue.submit('ollama@a', async () => {
    overlap += 1
    peak = Math.max(peak, overlap)
    order.push(`start${id}`)
    await sleep(12)
    order.push(`end${id}`)
    overlap -= 1
    return id
  })

  const results = await Promise.all([job(1), job(2), job(3)])
  check('三个任务全部完成', results.join(',') === '1,2,3', results.join(','))
  check('任意时刻只有一个任务在跑', peak === 1, `峰值 ${peak}`)
  check('按提交顺序执行', order.join(' ') === 'start1 end1 start2 end2 start3 end3', order.join(' '))
}

// --- 排队深度 ----
{
  const queue = createQueue()
  let release
  const blocked = new Promise(resolve => { release = resolve })
  const first = queue.submit('k', async () => { await blocked; return 1 })
  const second = queue.submit('k', async () => 2)
  await sleep(5)

  check('运行中: running=1 waiting=1', queue.depth('k').running === 1 && queue.depth('k').waiting === 1, JSON.stringify(queue.depth('k')))
  check('snapshot 含该 lane', queue.snapshot().some(row => row.key === 'k' && row.running === 1))

  release()
  await Promise.all([first, second])
  check('空 lane 被清理', queue.depth('k').running === 0 && queue.depth('k').waiting === 0)
  check('空闲时 snapshot 为空', queue.snapshot().length === 0, JSON.stringify(queue.snapshot()))
}

// --- 失败不堵队列 ----
{
  const queue = createQueue()
  const boom = queue.submit('k', async () => { throw new Error('boom') })
  const after = queue.submit('k', async () => 'ok')
  const caught = await boom.then(() => 'no-throw', error => error.message)
  check('失败原样抛出', caught === 'boom', caught)
  check('失败后后续任务照常执行', await after === 'ok')
}

// --- 中断 ----
{
  const queue = createQueue()
  const first = queue.submit('k', signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const second = queue.submit('k', async () => 'second')

  await sleep(5)
  check('interrupt 命中运行中的任务', queue.interrupt('k', new Error('停')) === true)
  const caught = await first.then(() => 'no-throw', error => error.message)
  check('中断以理由拒绝', caught === '停', caught)
  check('中断后队列继续', await second === 'second')
  check('空闲时 interrupt 返回 false', queue.interrupt('k') === false)
}

// --- 不同引擎并行 ----
{
  const queue = createQueue()
  let concurrent = 0
  let peak = 0
  const job = key => queue.submit(key, async () => {
    concurrent += 1
    peak = Math.max(peak, concurrent)
    await sleep(15)
    concurrent -= 1
  })
  await Promise.all([job('ollama@a'), job('llamacpp@b')])
  check('不同 lane 可以并行', peak === 2, `峰值 ${peak}`)
}

// --- 提交前已中止 ----
{
  const queue = createQueue()
  const controller = new AbortController()
  controller.abort(new Error('提前取消'))
  let ran = false
  const pending = queue.submit('k', async () => { ran = true }, { signal: controller.signal })
  const caught = await pending.then(() => 'no-throw', error => error.message)
  check('已中止的信号不执行任务', ran === false)
  check('已中止的信号给出理由', caught === '提前取消', caught)
}

// --- 外层信号中断运行中的任务 ----
{
  const queue = createQueue()
  const controller = new AbortController()
  const running = queue.submit('k', signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }), { signal: controller.signal })
  await sleep(5)
  controller.abort()
  const caught = await running.then(() => 'no-throw', error => error.message)
  check('外层 abort 透传到任务', caught === 'aborted', caught)
}

// --- total ----
{
  const queue = createQueue()
  const a = queue.submit('x', async () => { await sleep(10) })
  const b = queue.submit('y', async () => { await sleep(10) })
  await sleep(4)
  check('total 汇总所有 lane', queue.total().running === 2, JSON.stringify(queue.total()))
  await Promise.all([a, b])
  check('空闲后 total 归零', queue.total().running === 0 && queue.total().waiting === 0)
}

// --- 排队上限 ---
{
  const queue = createQueue()
  let release
  const hold = new Promise(resolve => { release = resolve })
  const blocker = queue.submit('k', async () => { await hold })
  const late = queue.submit('k', async () => 'never', { waitTimeoutMs: 40 })

  const caught = await late.then(() => 'no-throw', error => ({ message: error.message, code: error.code }))
  check('排队超时以 QUEUE_TIMEOUT 拒绝', caught.code === 'QUEUE_TIMEOUT', JSON.stringify(caught))
  check('超时任务不再占位', queue.depth('k').waiting === 0, JSON.stringify(queue.depth('k')))

  release()
  await blocker
  check('释放后车道回到空闲', queue.depth('k').running === 0 && queue.depth('k').waiting === 0)
}

// 未被超时误伤的任务照常完成
{
  const queue = createQueue()
  const quick = await queue.submit('k', async () => { await sleep(20); return 'ok' }, { waitTimeoutMs: 200 })
  check('及时开始时计时器不误杀', quick === 'ok', String(quick))
}

console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
