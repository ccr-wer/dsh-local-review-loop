/**
 * Starting a local engine from the settings page.
 *
 * Scope and safety:
 *  - only two commands are ever built, and never through a shell (no
 *    `shell: true`), so a configured path cannot smuggle extra arguments;
 *  - the child is detached and unreferenced, so it outlives the request and does
 *    not keep DSH alive;
 *  - starting is idempotent: if the port already answers, nothing is spawned;
 *  - llama.cpp needs a model file, which must exist on disk before we spawn.
 *
 * Failure reporting matters more than success here: a spawn error (ENOENT on a
 * missing binary) arrives as an async `error` event, not as a thrown exception,
 * so it has to be captured explicitly or the caller waits out the full timeout
 * for a process that never existed.
 *
 * @module src/engine-start.js
 */

import { spawn as nodeSpawn } from 'node:child_process'
import fs from 'node:fs'

export const DEFAULT_OLLAMA_BIN = 'ollama'
export const DEFAULT_LLAMACPP_BIN = 'llama-server'
export const DEFAULT_LLAMACPP_PORT = 8080

/** One start per engine at a time, across overlapping RPC calls. */
const inFlight = new Set()

/**
 * Build the argv for one engine. Pure, so it can be asserted without spawning.
 * @returns {{bin: string, args: string[]}}
 */
export function buildCommand(kind, config = {}) {
  if (kind === 'ollama') {
    return { bin: config.ollamaBin || DEFAULT_OLLAMA_BIN, args: ['serve'] }
  }
  if (kind === 'llamacpp') {
    const model = String(config.llamacppModel ?? '').trim()
    if (model === '') throw new Error('llama.cpp 需要先填写 gguf 模型路径')
    const port = Number(config.llamacppPort) || DEFAULT_LLAMACPP_PORT
    return {
      bin: config.llamacppBin || DEFAULT_LLAMACPP_BIN,
      args: ['-m', model, '--host', '127.0.0.1', '--port', String(port)],
    }
  }
  throw new Error(`未知引擎类型：${kind}`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * @param {'ollama'|'llamacpp'} kind
 * @param {object} config
 * @param {{spawnFn?: Function, scanFn: Function, timeoutMs?: number, intervalMs?: number}} deps
 */
export async function startEngine(kind, config = {}, deps = {}) {
  const spawnFn = deps.spawnFn ?? nodeSpawn
  const scanFn = deps.scanFn
  const timeoutMs = deps.timeoutMs ?? 20_000
  const intervalMs = deps.intervalMs ?? 500
  if (typeof scanFn !== 'function') throw new Error('缺少扫描函数')
  if (kind !== 'ollama' && kind !== 'llamacpp') throw new Error(`未知引擎类型：${kind}`)
  if (inFlight.has(kind)) return { started: false, running: false, reason: '该引擎正在启动中，请稍候' }

  inFlight.add(kind)
  try {
    const ports = kind === 'ollama'
      ? { ollamaPorts: config.ollamaPorts }
      : { llamacppPorts: config.llamacppPorts }
    const host = config.host ?? '127.0.0.1'

    const before = await scanFn(host, ports)
    if ((before?.engines ?? []).some(engine => engine.kind === kind)) {
      return { started: false, running: true, reason: '引擎已在运行' }
    }

    // llama.cpp must point at a real file before anything is spawned.
    if (kind === 'llamacpp') {
      const model = String(config.llamacppModel ?? '').trim()
      if (model === '') throw new Error('llama.cpp 需要先填写 gguf 模型路径')
      if (!fs.existsSync(model)) throw new Error(`gguf 文件不存在：${model}`)
    }

    const { bin, args } = buildCommand(kind, config)
    let child
    try {
      child = spawnFn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true })
    } catch (error) {
      throw new Error(`无法启动 ${bin}：${error?.message ?? error}`)
    }
    if (child && typeof child.unref === 'function') child.unref()

    // ENOENT/EACCES surface here, asynchronously.
    let spawnError = ''
    if (child && typeof child.on === 'function') {
      child.on('error', error => { spawnError = String(error?.message ?? error) })
    }

    const deadline = Date.now() + timeoutMs
    let lastError = ''
    while (Date.now() < deadline) {
      if (spawnError !== '') { lastError = `启动失败：${spawnError}`; break }
      if (child && child.exitCode !== null && child.exitCode !== undefined) {
        lastError = `进程已退出（code ${child.exitCode}）`
        break
      }
      await sleep(intervalMs)
      const after = await scanFn(host, ports)
      if ((after?.engines ?? []).some(engine => engine.kind === kind)) {
        return { started: true, running: true, bin, args, pid: child?.pid ?? null }
      }
    }

    return {
      started: false,
      running: false,
      bin,
      args,
      pid: child?.pid ?? null,
      reason: lastError || `已启动但 ${Math.round(timeoutMs / 1000)} 秒内没有响应，查看引擎自身日志`,
    }
  } finally {
    inFlight.delete(kind)
  }
}
