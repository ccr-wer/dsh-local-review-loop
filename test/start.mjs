/**
 * Offline tests for the "start an engine" action: command construction,
 * idempotency, spawn/timeout/exit paths. Nothing here spawns a real process.
 *
 *   node test/start.mjs
 */

import { buildCommand, startEngine } from '../src/engine-start.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

check('ollama 命令只有 serve', (() => {
  const cmd = buildCommand('ollama', {})
  return cmd.bin === 'ollama' && cmd.args.length === 1 && cmd.args[0] === 'serve'
})())

check('llama.cpp 命令带模型与端口', (() => {
  const cmd = buildCommand('llamacpp', { llamacppModel: 'D:/m/a.gguf', llamacppPort: 9911 })
  return cmd.bin === 'llama-server'
    && cmd.args[0] === '-m' && cmd.args[1] === 'D:/m/a.gguf'
    && cmd.args.includes('--port') && cmd.args.includes('9911')
})())

check('未知类型被拒绝', (() => {
  try { buildCommand('vllm', {}); return false } catch { return true }
})())

check('llama.cpp 缺模型路径被拒绝', (() => {
  try { buildCommand('llamacpp', {}); return false } catch (error) { return /gguf/u.test(error.message) }
})())

// 已在运行：不应 spawn
let spawned = 0
const runningScan = async () => ({ engines: [{ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: [] }] })
const idle = await startEngine('ollama', {}, {
  spawnFn: () => { spawned += 1 },
  scanFn: runningScan,
})
check('引擎已在运行时不重复启动', idle.started === false && idle.running === true && spawned === 0)

// 启动后出现：应 spawn 并等到就绪
let calls = 0
const spawnArgs = []
const eventually = async () => {
  calls += 1
  return { engines: calls >= 3 ? [{ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: [] }] : [] }
}
const started = await startEngine('ollama', {}, {
  spawnFn: (bin, args, options) => {
    spawnArgs.push({ bin, args, options })
    return { pid: 4321, unref() {}, exitCode: null }
  },
  scanFn: eventually,
  intervalMs: 1,
  timeoutMs: 2000,
})
check('启动成功并被识别', started.started === true && started.pid === 4321)
check('detached 且不继承 stdio', spawnArgs[0]?.options?.detached === true && spawnArgs[0]?.options?.stdio === 'ignore')

// 进程立刻退出：应快速失败而不是等满超时
const dead = await startEngine('ollama', {}, {
  spawnFn: () => ({ pid: 1, unref() {}, exitCode: 127 }),
  scanFn: async () => ({ engines: [] }),
  intervalMs: 1,
  timeoutMs: 5000,
})
check('进程异常退出会被报告', dead.started === false && /退出/u.test(dead.reason ?? ''), dead.reason)

// 超时：不假装成功
const timeout = await startEngine('ollama', {}, {
  spawnFn: () => ({ pid: 2, unref() {}, exitCode: null }),
  scanFn: async () => ({ engines: [] }),
  intervalMs: 1,
  timeoutMs: 30,
})
check('超时如实报告', timeout.started === false && timeout.running === false && /没有响应/u.test(timeout.reason ?? ''))

// llama.cpp 文件不存在：不 spawn
let llamaSpawned = 0
let threw = ''
try {
  await startEngine('llamacpp', { llamacppModel: 'D:/definitely/missing.gguf' }, {
    spawnFn: () => { llamaSpawned += 1 },
    scanFn: async () => ({ engines: [] }),
  })
} catch (error) {
  threw = String(error.message)
}
check('gguf 不存在时拒绝启动', /不存在/u.test(threw) && llamaSpawned === 0, threw)

// spawn 失败（ENOENT 等）走异步 error 事件，必须快速报错而不是等满超时。
const spawnFailed = await startEngine('ollama', {}, {
  spawnFn: () => ({
    pid: 3,
    unref() {},
    exitCode: null,
    on(event, callback) { if (event === 'error') setTimeout(() => callback(new Error('spawn ollama ENOENT')), 5) },
  }),
  scanFn: async () => ({ engines: [] }),
  intervalMs: 1,
  timeoutMs: 5000,
})
check('spawn 失败被快速报告', spawnFailed.started === false && /ENOENT/u.test(spawnFailed.reason ?? ''), spawnFailed.reason)

// 并发点击：第二次不得再拉起一个进程。
let concurrentSpawns = 0
const slow = () => new Promise(() => {})
const first = startEngine('ollama', {}, {
  spawnFn: () => { concurrentSpawns += 1; return { pid: 9, unref() {}, exitCode: null, on() {} } },
  scanFn: async () => ({ engines: [] }),
  intervalMs: 5,
  timeoutMs: 30,
})
const second = await startEngine('ollama', {}, {
  spawnFn: () => { concurrentSpawns += 1; return { pid: 10, unref() {}, exitCode: null, on() {} } },
  scanFn: slow,
})
await first
check('并发启动不重复拉起', second.started === false && /启动中/u.test(second.reason ?? '') && concurrentSpawns === 1, second.reason)

check('未知类型在入口就拒绝', (() => {
  try { buildCommand('vllm', {}); return false } catch { return true }
})())

console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
