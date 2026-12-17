/**
 * Offline tests for the "start an engine" action: command construction,
 * idempotency, spawn/timeout/exit paths. Nothing here spawns a real process.
 *
 *   node test/start.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommand, startEngine } from '../src/engine-start.js'
let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}
// --- 命令构造 ----------------------------------------------------------------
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
// 附加参数：字符串拆成数组，绝不经过 shell
check('附加参数进入 argv 且仍是数组', (() => {
  const cmd = buildCommand('ollama', { extraArgs: { ollama: '--verbose --log-format json' } })
  return Array.isArray(cmd.args)
    && cmd.args.includes('--verbose')
    && cmd.args.includes('json')
    && !cmd.args.some(item => item.includes('&&') || item.includes('|'))
})())
// --- 已在运行 ----------------------------------------------------------------
let spawned = 0
const idle = await startEngine('ollama', {}, {
  spawnFn: () => { spawned += 1 },
  probe: async () => true,
})
check('引擎已在运行时不重复启动', idle.started === false && idle.running === true && spawned === 0)
// --- 启动成功 ----------------------------------------------------------------
let calls = 0
const spawnArgs = []
const started = await startEngine('ollama', {}, {
  spawnFn: (bin, args, options) => {
    spawnArgs.push({ bin, args, options })
    return { pid: 4321, unref() {}, exitCode: null, on() {} }
  },
  probe: async () => { calls += 1; return calls >= 3 },
  remember: () => {},
  intervalMs: 1,
  timeoutMs: 2000,
})
check('启动成功并被识别', started.started === true && started.pid === 4321, JSON.stringify(started))
check('detached 且不继承 stdio', spawnArgs[0]?.options?.detached === true && spawnArgs[0]?.options?.stdio === 'ignore')
// --- 进程立刻退出：快速失败而不是等满超时 ------------------------------------
const dead = await startEngine('ollama', {}, {
  spawnFn: () => ({ pid: 1, unref() {}, exitCode: 127, on() {} }),
  probe: async () => false,
  intervalMs: 1,
  timeoutMs: 2000,
})
check('进程退出时快速失败', dead.started === false && /退出/u.test(dead.reason ?? ''), dead.reason)
// --- gguf 不存在：预检在 spawn 之前 ------------------------------------------
let llamaSpawned = 0
let threw = ''
try {
  await startEngine('llamacpp', { llamacppModel: 'D:/definitely/missing.gguf' }, {
    spawnFn: () => { llamaSpawned += 1 },
    probe: async () => false,
  })
} catch (error) {
  threw = String(error.message)
}
check('gguf 不存在时拒绝启动', /不存在/u.test(threw) && llamaSpawned === 0, threw)
// --- spawn 失败（ENOENT）走异步 error 事件 -----------------------------------
const spawnFailed = await startEngine('ollama', {}, {
  spawnFn: () => ({
    pid: 3,
    unref() {},
    exitCode: null,
    on(event, callback) { if (event === 'error') setTimeout(() => callback(new Error('spawn ollama ENOENT')), 5) },
  }),
  probe: async () => false,
  intervalMs: 1,
  timeoutMs: 5000,
})
check('spawn 失败被快速报告', spawnFailed.started === false && /ENOENT/u.test(spawnFailed.reason ?? ''), spawnFailed.reason)
// --- 并发点击：第二次不得再拉起一个进程 --------------------------------------
let concurrentSpawns = 0
const slow = () => new Promise(() => {})
const first = startEngine('ollama', {}, {
  spawnFn: () => { concurrentSpawns += 1; return { pid: 9, unref() {}, exitCode: null, on() {} } },
  probe: async () => false,
  intervalMs: 5,
  timeoutMs: 30,
})
const second = await startEngine('ollama', {}, {
  spawnFn: () => { concurrentSpawns += 1; return { pid: 10, unref() {}, exitCode: null, on() {} } },
  probe: slow,
})
await first
check('并发启动不重复拉起', second.started === false && /启动中/u.test(second.reason ?? '') && concurrentSpawns === 1, second.reason)
console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
