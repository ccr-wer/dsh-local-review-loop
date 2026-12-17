/**
 * Starting a local engine from the settings page.
 *
 * This module owns the *mechanism* — spawn, readiness, timeout, concurrency —
 * while the *specifics* (binary, argv, preconditions, capability) live in the
 * adapter registry. Nothing here knows an engine by name.
 *
 * Scope and safety:
 *  - argv is always an array, never a shell string, so a configured path cannot
 *    smuggle extra arguments;
 *  - the child is detached and unreferenced, so it outlives the request and does
 *    not keep DSH alive;
 *  - starting is idempotent: if the probe already answers, nothing is spawned;
 *  - preconditions run before spawn, so a missing binary or model file fails
 *    immediately instead of after the readiness timeout.
 *
 * Failure reporting matters more than success here: a spawn error (ENOENT on a
 * missing binary) arrives as an async `error` event, not as a thrown exception,
 * so it has to be captured explicitly or the caller waits out the full timeout
 * for a process that never existed.
 *
 * @module src/engine-start
 */

import { spawn as nodeSpawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { adapterOf, baseUrlOf, normalizeExtraArgs, probeAdapter } from './engines.js'
import { remember } from './processes.js'

export { DEFAULT_LLAMACPP_BIN, DEFAULT_LLAMACPP_PORT, DEFAULT_OLLAMA_BIN } from './constants.js'

/** One start per engine at a time, across overlapping RPC calls. */
const inFlight = new Set()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Build the argv for one engine. Pure, so it can be asserted without spawning.
 *
 * @param {string} kind
 * @param {object} [config]
 * @returns {{bin: string, args: string[], cwd?: string}}
 */
export function buildCommand(kind, config = {}) {
  const adapter = adapterOf(kind)
  const extra = normalizeExtraArgs(config.extraArgs?.[kind] ?? config[`${kind}Args`])
  return adapter.start(config, extra)
}

/**
 * Run an adapter's preconditions before anything is spawned.
 *
 * @param {import('./engines.js').EngineAdapter} adapter
 * @param {object} config
 */
function runPreflight(adapter, config) {
  const check = adapter.preflight?.(config)
  if (!check) return
  if (!fs.existsSync(check.path)) throw new Error(check.message)
  for (const file of check.requireFiles ?? []) {
    if (!fs.existsSync(path.join(check.path, file))) throw new Error(`目录里没有 ${file}：${check.path}`)
  }
}

/**
 * @param {string} kind
 * @param {object} [config]
 * @param {{spawnFn?: Function, scanFn?: Function, probe?: Function, timeoutMs?: number, intervalMs?: number}} [deps]
 */
export async function startEngine(kind, config = {}, deps = {}) {
  const adapter = adapterOf(kind)
  const spawnFn = deps.spawnFn ?? nodeSpawn
  const timeoutMs = deps.timeoutMs ?? adapter.timeoutMs
  const intervalMs = deps.intervalMs ?? 500

  if (inFlight.has(kind)) return { started: false, running: false, reason: '该引擎正在启动中，请稍候' }

  inFlight.add(kind)
  try {
    // Readiness is asked once, in one place: the adapter's own probe path.
    const isReady = async () => {
      if (typeof deps.probe === 'function') return (await deps.probe()) === true
      const result = await probeAdapter(adapter, baseUrlOf(adapter, config))
      return result.ok === true
    }

    if (await isReady()) return { started: false, running: true, reason: '引擎已在运行' }

    runPreflight(adapter, config)

    const built = buildCommand(kind, config)
    const bin = built.bin
    const args = built.args
    // Declared before the spawn so the async `error` handler can write to it.
    let lastError = ''
    let child
    try {
      child = spawnFn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: built.cwd })
      child?.on?.('error', error => {
        lastError = `${bin} 启动失败：${error?.message ?? error}`
      })
    } catch (error) {
      throw new Error(`无法启动 ${bin}：${error?.message ?? error}`)
    }
    child?.unref?.()

    // A spawn failure is an async event, so waiting only on the clock would turn
    // a missing binary into a 90-second hang.
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (lastError !== '') break
      if (child?.exitCode !== null && child?.exitCode !== undefined && child.exitCode !== 0) {
        lastError = `进程已退出（code ${child.exitCode}）`
        break
      }
      await sleep(intervalMs)
      if (await isReady()) {
        // Record the pid so the settings page can stop what it started; a pid
        // we never spawned stays untouchable. Injectable so tests never touch
        // the real state file.
        const keep = deps.remember ?? remember
        keep(kind, { pid: child?.pid, bin })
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
