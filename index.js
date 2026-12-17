/**
 * dsh-local-review-loop — plugin entry.
 *
 * Design constraint from the user: the plugin must not have to change when DSH
 * changes. So this entry is written as a *probe*, not as a client of a fixed
 * API: it discovers what the host offers, uses what it finds, records what it
 * saw in ~/.dsh/dsh-local-review-loop/boot.json, and degrades to a no-UI module
 * when a surface is missing. There is no version check and no `@deepseek-ai/*`
 * import anywhere in the package.
 *
 * @module index.js
 */

import fs from 'node:fs'

import { cleanAll } from './src/clean.js'
import { startEngine } from './src/engine-start.js'
import { adapterOf, baseUrlOf, normalizeExtraArgs, probeAdapter } from './src/engines.js'
import { stopEngine } from './src/processes.js'
import { createQueue } from './src/queue.js'
import { listResident } from './src/residency.js'
import { generateText } from './src/local.js'
import { DEFAULT_MAX_ROUNDS, runLoop } from './src/review.js'
import { scan } from './src/scan.js'
import { detect, readConfig, reviewWithSessionModel, askSessionModel, service, writeBoot, writeConfig } from './src/kernel.js'

export const name = 'local-review-loop'
// Read once from package.json: a hand-maintained copy had already drifted.
export const version = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

/**
 * One serial lane per engine. Two concurrent turns against the same GPU do not
 * finish faster — they contend for the same VRAM and can force a reload.
 */
const lanes = createQueue()

/** Default cap on queue waiting; past it the task is routed to the session model. */
const DEFAULT_QUEUE_WAIT_SECONDS = 60

/** Surfaced for tests and for a future CLI; the UI never calls these directly. */
export { cleanAll, runLoop, scan }

/** The live lane set, exported for tests; the UI reads it through `status`. */
export const requestQueue = lanes

const CHANNEL = 'local-review-loop'
const ENDPOINTS = ['status', 'scan', 'clean', 'save', 'start', 'stop']

/** Human-readable summary of a loop result, for the tool channel. */
export function formatRun(result) {
  const lines = [
    `状态：${result?.status ?? 'unknown'}`,
    result?.engine ? `引擎：${result.engine} · 模型 ${result.model}` : '',
    Array.isArray(result?.rounds) ? `轮数：${result.rounds.length}` : '',
    result?.reason ? `说明：${result.reason}` : '',
    '',
    String(result?.output ?? '').slice(0, 4000),
  ]
  return lines.filter(line => line !== '').join('\n')
}

/** The in-session entry points: the agent calls these, the settings page does not. */
function toolDefs(ctx) {
  const settings = readConfig()
  return [
    {
      name: 'local_review_run',
      description: '用本地模型执行一个任务，由当前会话模型验收；不通过时带着验收意见自动重跑。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '要本地模型完成的任务' },
          maxRounds: { type: 'number', description: '最大轮数，默认 3' },
          model: { type: 'string', description: '指定本地模型 id，可省略用设置页选的模型' },
        },
        required: ['task'],
        additionalProperties: false,
      },
      output: 'text',
      async execute(args) {
        const result = await runTask(ctx, { task: args?.task, maxRounds: args?.maxRounds, model: args?.model })
        return formatRun(result)
      },
    },
    {
      name: 'local_engines',
      description: '列出本机能用的本地模型引擎与模型（Ollama / llama.cpp）。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: 'text',
      async execute() {
        const scanned = await scan(settings.host ?? '127.0.0.1', {
          ollamaPorts: settings.ollamaPorts,
          llamacppPorts: settings.llamacppPorts,
        })
        if (scanned.engines.length === 0) return '未发现本地引擎。'
        const lines = []
        for (const engine of scanned.engines) {
          const models = (engine.models ?? []).map(m => m.id).join(', ') || '（无模型）'
          const resident = engine.kind === 'ollama' ? await listResident(engine, { timeoutMs: 1500 }) : { ok: false, models: [], reason: 'llama.cpp 无驻留接口' }
          const held = resident.ok === true
            ? (resident.models.length === 0
                ? '驻留 0（显存已释放）'
                : `驻留 ${resident.models.length}：${resident.models.map(m => `${m.name}（${Math.round(m.vramBytes / 1024 / 1024)} MB 显存）`).join('、')}`)
            : `驻留未知（${resident.reason}）`
          lines.push(`${engine.kind} @ ${engine.baseUrl}\n  模型：${models}\n  ${held}`)
        }
        return lines.join('\n')
      },
    },
    {
      name: 'local_cache_clean',
      description: '清空本机本地模型的 KV 缓存（全部卸载，无法按任务区分）。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: 'text',
      async execute() {
        const scanned = await scan(settings.host ?? '127.0.0.1', {
          ollamaPorts: settings.ollamaPorts,
          llamacppPorts: settings.llamacppPorts,
        })
        const cleaned = await cleanAll(scanned)
        return cleaned.results.map(row => `${row.model}: ${row.detail}`).join('\n') || '没有可清理的引擎。'
      },
    },
  ]
}

/**
 * One authenticated POST route per endpoint under `/api/<channel>/<endpoint>`,
 * the same bridge DSH's own settings surfaces use. The envelope shape is the
 * one the client's `connection.rpc.call()` sends.
 */
function registerTransport(connection, handler) {
  const disposers = []
  try {
    for (const endpoint of ENDPOINTS) {
      const method = `${CHANNEL}/${endpoint}`
      disposers.push(connection.fetch.register({
        path: `/api/${method}`,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          let envelope
          try {
            envelope = await request.json()
          } catch {
            return new Response('invalid JSON', { status: 400 })
          }
          if (envelope?.type !== 'client-request' || envelope?.method !== method) {
            return new Response('invalid RPC envelope', { status: 400 })
          }
          let result
          try {
            result = { ok: true, value: await handler(endpoint, envelope.payload, request.signal) }
          } catch (error) {
            result = { ok: false, error: { message: String(error?.message ?? error) } }
          }
          return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result })
        },
      }))
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* ignore */ } }
    throw error
  }
  return () => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* ignore */ } }
  }
}

export function apply(ctx, config = {}) {
  const startedAt = new Date().toISOString()
  const capabilities = detect(ctx)
  const stored = readConfig()
  const settings = { ...stored, ...(config && typeof config === 'object' ? config : {}) }

  const receipt = {
    plugin: name,
    version,
    startedAt,
    capabilities,
    config: {
      maxRounds: settings.maxRounds ?? DEFAULT_MAX_ROUNDS,
      host: settings.host ?? '127.0.0.1',
      enabled: settings.enabled === true,
    },
    section: { attempted: false, registered: false, error: '', shape: [] },
    scan: null,
  }

  // The Settings entry is a *client* slot (`settings.section`), registered by
  // client.js — the host has no such API. Earlier builds of this plugin probed
  // `ctx.settings.section` here; that was wrong and is gone. The receipt keeps
  // the observation so a live install can still be diagnosed.
  receipt.section = { mode: 'client-slot', settingsService: capabilities.settings }

  // One background scan at mount so the settings page has something to show
  // without the user pressing anything. Failures are recorded, never thrown:
  // a plugin that crashes on mount disappears from the product entirely.
  const host = settings.host ?? '127.0.0.1'
  const ports = { ollamaPorts: settings.ollamaPorts, llamacppPorts: settings.llamacppPorts }
  scan(host, ports)
    .then(result => {
      receipt.scan = {
        engines: result.engines.map(engine => ({
          kind: engine.kind,
          baseUrl: engine.baseUrl,
          models: engine.models.map(model => model.id),
        })),
        scannedAt: result.scannedAt,
      }
    })
    .catch(error => {
      receipt.scan = { error: String(error?.message ?? error) }
    })
    .finally(() => writeBoot(receipt))

  // Settings RPC. Registered only when the host actually offers a connection;
  // a missing bridge leaves the page in its read-only state instead of failing
  // the whole plugin.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection'], scoped => {
        scoped.effect(() => registerTransport(scoped.connection, async (endpoint, payload) => {
          if (endpoint === 'status') {
            const result = await scan(settings.host ?? '127.0.0.1', {
              ollamaPorts: settings.ollamaPorts,
              llamacppPorts: settings.llamacppPorts,
            })
            const stored = readConfig()
            // Residency is a per-adapter capability: Ollama answers /api/ps,
            // llama.cpp has no such endpoint. Missing data stays missing rather
            // than being reported as zero.
            const resident = []
            for (const engine of result.engines) {
              if (engine.kind !== 'ollama') continue
              const live = await listResident(engine, { timeoutMs: 1200 })
              if (live.ok === true) resident.push({ kind: engine.kind, baseUrl: engine.baseUrl, models: live.models })
            }
            return {
              engines: result.engines,
              scannedAt: result.scannedAt,
              config: stored,
              resident,
              queue: lanes.snapshot(),
              reviewerAvailable: service(scoped, 'llm') !== null || service(ctx, 'llm') !== null,
            }
          }
          if (endpoint === 'scan') return scan(settings.host ?? '127.0.0.1', { ollamaPorts: settings.ollamaPorts, llamacppPorts: settings.llamacppPorts })
          if (endpoint === 'clean') {
            const scanned = await scan(settings.host ?? '127.0.0.1', {
              ollamaPorts: settings.ollamaPorts,
              llamacppPorts: settings.llamacppPorts,
            })
            // 每个引擎只用自己的接口清理（Ollama 卸载 / llama.cpp 如实报告），
            // 所以先按 kind 缩小范围再交给 cleanAll。
            const only = typeof payload?.kind === 'string' && payload.kind !== '' ? payload.kind : null
            const scope = only === null
              ? scanned
              : { ...scanned, engines: scanned.engines.filter(engine => engine.kind === only) }
            return cleanAll(scope)
          }
          if (endpoint === 'save') {
            return chooseEngine({
              model: payload?.model,
              maxRounds: payload?.maxRounds,
              enabled: payload?.enabled,
              llamacppModel: payload?.llamacppModel,
              keepAlive: payload?.keepAlive,
              extraArgs: payload?.extraArgs,
            })
          }
          if (endpoint === 'start') {
            const live = { ...settings, ...readConfig(), host: settings.host ?? '127.0.0.1' }
            // Readiness is the adapter's own probe path, so the starter needs no
            // knowledge of which engine it is dealing with.
            const adapter = adapterOf(String(payload?.kind))
            return startEngine(payload?.kind, live, {
              probe: async () => (await probeAdapter(adapter, baseUrlOf(adapter, live), 2000)).ok === true,
            })
          }
          if (endpoint === 'stop') {
            // Only a pid this plugin recorded is ever stopped; anything started
            // by hand is reported instead of guessed at.
            return stopEngine(String(payload?.kind))
          }
          return null
        }), 'local-review-loop: settings rpc')
      })
    } catch (error) {
      receipt.rpc = { error: String(error?.message ?? error) }
    }
  }

  // In-session entry points. `tools` is the surface the agent itself calls, so
  // the settings page never needs a task box.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], scoped => {
        const disposers = []
        const defs = toolDefs(ctx)
        scoped.effect(() => {
          for (const def of defs) {
            const dispose = scoped.tools.register(def)
            if (typeof dispose === 'function') disposers.push(dispose)
          }
          return () => {
            for (const dispose of disposers.reverse()) { try { dispose() } catch { /* ignore */ } }
          }
        }, 'local-review-loop: tools')
        receipt.tools = { registered: defs.map(def => def.name) }
      })
    } catch (error) {
      receipt.tools = { error: String(error?.message ?? error) }
    }
  }

  writeBoot(receipt)
  return () => {
    writeBoot({ ...receipt, stoppedAt: new Date().toISOString() })
  }
}

/** Pick the engine/model the settings page chose, falling back to the first one. */
export function pickEngine(scanResult, engineKind, modelId) {
  const engines = scanResult?.engines ?? []
  const ordered = engineKind ? engines.filter(row => row.kind === engineKind).concat(engines.filter(row => row.kind !== engineKind)) : engines
  for (const engine of ordered) {
    const models = engine.models ?? []
    if (models.length === 0) {
      if (modelId === undefined || modelId === '') return { engine, model: '' }
      continue
    }
    if (!modelId) return { engine, model: models[0].id }
    const hit = models.find(row => row.id === modelId)
    if (hit) return { engine, model: hit.id }
  }
  return null
}

function buildPrompt(task, feedback, round) {
  if (round === 1 || feedback === '') {
    return `${task}\n\n直接给出最终结果，不要解释你的思路。`
  }
  return [
    task,
    '',
    '你上一版的结果没有通过验收，问题如下：',
    feedback,
    '',
    '请针对这些问题重做，直接给出修正后的最终结果。',
  ].join('\n')
}

/**
 * The whole point of the plugin: local model executes, the session model judges,
 * and a rejection loops back with the reviewer's notes.
 */
export async function runTask(ctx, { task, maxRounds, model, signal, engines } = {}) {
  const gate = readConfig()
  if (gate.enabled !== true) {
    return { status: 'disabled', reason: '本地模型未启用为子 Agent：请到设置页开启' }
  }
  if (typeof task !== 'string' || task.trim() === '') {
    return { status: 'no-task', reason: '没有给出任务内容' }
  }
  const cfg = readConfig()
  // `engines` is the test seam: it skips the port scan so the chain can be
  // driven deterministically without binding real engine ports.
  const scanned = Array.isArray(engines) ? { engines } : await scan(cfg.host ?? '127.0.0.1', {
    ollamaPorts: cfg.ollamaPorts,
    llamacppPorts: cfg.llamacppPorts,
  })
  const chosen = pickEngine(scanned, cfg.engine, model || cfg.model)
  if (chosen === null) {
    // Distinguish "nothing is running" from "something is running but not the
    // model you asked for" — they need different fixes from the user.
    if ((scanned.engines ?? []).length > 0) {
      return { status: 'no-model', reason: `已发现 ${scanned.engines.length} 个本地引擎，但没有匹配的模型` }
    }
    return { status: 'no-engine', reason: '没有可用的本地引擎或模型' }
  }
  if (chosen.model === '') {
    return { status: 'no-model', reason: `${chosen.engine.kind} 上没有已加载的模型` }
  }

  const rawRounds = Number.isFinite(Number(maxRounds)) && Number(maxRounds) > 0
    ? Number(maxRounds)
    : (Number(cfg.maxRounds) || DEFAULT_MAX_ROUNDS)
  const rounds = Math.min(10, Math.max(1, Math.floor(rawRounds)))

  // How long a task may sit behind another one. Past this the task is routed to
  // the session model rather than silently waiting.
  const waitSeconds = Number(cfg.queueWaitSeconds)
  const waitMs = (Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds : DEFAULT_QUEUE_WAIT_SECONDS) * 1000

  const result = await runLoop({
    task,
    maxRounds: rounds,
    signal,
    generate: ({ feedback, round, signal: inner }) => {
      // Serialize per engine, not globally: llama.cpp and Ollama can run at the
      // same time, but two turns inside one of them cannot.
      const lane = `${chosen.engine.kind}@${chosen.engine.baseUrl}`
      return lanes.submit(lane, runSignal => generateText(chosen.engine, {
        model: chosen.model,
        prompt: buildPrompt(task, feedback, round),
        signal: runSignal,
        keepAlive: cfg.keepAlive,
      }), {
        signal: inner,
        label: `${task.slice(0, 24)} · round ${round}`,
        // Waiting in line is bounded; the generation itself is not touched here.
        waitTimeoutMs: waitMs,
      })
    },
    review: ({ output, signal: inner }) => review(ctx, { task, output, signal: inner }),
  })

  // The lane stayed busy past the wait budget: hand this task to the session
  // model instead of leaving the caller stuck. It is a real route change, so the
  // result says so and no local round is claimed.
  if (result?.status === 'generate-failed' && result?.code === 'QUEUE_TIMEOUT') {
    const drafted = await askSessionModel(ctx, { prompt: buildPrompt(task, '', 1), signal })
    if (drafted.ok === true) {
      return {
        status: 'session-fallback',
        route: 'session',
        reason: `本地引擎排队超过 ${Math.round(waitMs / 1000)} 秒，已改由会话模型完成；本轮没有本地执行，也没有经过验收`,
        output: drafted.text,
        rounds: [],
      }
    }
    return {
      status: 'busy',
      route: 'none',
      reason: `本地引擎排队超过 ${Math.round(waitMs / 1000)} 秒，且会话模型不可用：${drafted.reason}`,
      rounds: [],
    }
  }

  return { ...result, engine: chosen.engine.kind, model: chosen.model }
}

/** Persist the user's execution-model choice and the on/off switch. */
export function chooseEngine(patch) {
  // Merge over what is stored: a save from the UI carries only model/rounds/
  // enabled, so a blind `engine: null` would forget the chosen engine every
  // time the switch was flipped.
  const current = readConfig()
  const next = {
    engine: typeof patch?.engine === 'string' ? patch.engine : (current.engine ?? null),
    model: typeof patch?.model === 'string' ? patch.model : (current.model ?? null),
    maxRounds: patch?.maxRounds ?? current.maxRounds ?? DEFAULT_MAX_ROUNDS,
  }
  if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled
  // 排队上限：指令 1–600 秒，超出则回到默认。
  if (patch?.queueWaitSeconds !== undefined) {
    const seconds = Math.floor(Number(patch.queueWaitSeconds))
    next.queueWaitSeconds = Number.isFinite(seconds) && seconds >= 1 && seconds <= 600
      ? seconds
      : DEFAULT_QUEUE_WAIT_SECONDS
  }
  if (typeof patch?.llamacppModel === 'string') next.llamacppModel = patch.llamacppModel.trim()
  // 驻留时长：模型在一次生成后多久释放显存。只接受 Ollama 的时长写法，
  // 否则写空（回到 Ollama 默认）而不是存一条无效值。
  if (typeof patch?.keepAlive === 'string') {
    const raw = patch.keepAlive.trim()
    next.keepAlive = /^-?\d+(?:\.\d+)?(?:ms|s|m|h)$/u.test(raw) ? raw : ''
  }
  // 附加参数按引擎分别存，值只可能是数组（永不是 shell 字符串）。
  if (patch?.extraArgs && typeof patch.extraArgs === 'object' && !Array.isArray(patch.extraArgs)) {
    const merged = { ...(next.extraArgs ?? {}) }
    for (const [kind, value] of Object.entries(patch.extraArgs)) {
      const args = normalizeExtraArgs(value)
      if (args.length === 0) delete merged[kind]
      else merged[kind] = args
    }
    next.extraArgs = merged
  }
  return writeConfig(next)
}

/** Full status for the settings view: engines, config, and the reviewer seam. */
export async function status(ctx) {
  const settings = readConfig()
  const result = await scan(settings.host ?? '127.0.0.1', {
    ollamaPorts: settings.ollamaPorts,
    llamacppPorts: settings.llamacppPorts,
  })
  const llm = service(ctx, 'llm')
  return {
    engines: result.engines,
    scannedAt: result.scannedAt,
    config: settings,
    reviewerAvailable: llm !== null,
  }
}

/** Review one batch of output with the current session model. */
export async function review(ctx, { task, output, signal }) {
  // A long local dump is billed twice (prompt + judge attention) and can push
  // the reviewer past its own window, so the judge sees a bounded slice.
  const LIMIT = 8000
  const text = String(output ?? '')
  const body = text.length > LIMIT ? `${text.slice(0, LIMIT)}\n…（已截断，原长 ${text.length} 字符）` : text
  const prompt = [
    '你是验收者。只判断结果是否满足任务要求，不要重写结果。',
    `任务：${task}`,
    `结果：${body}`,
    '第一行只写 PASS 或 FAIL，第二行起写理由或需要修改的点。',
  ].join('\n')
  const verdict = await reviewWithSessionModel(ctx, { prompt, signal })
  if (verdict.ok !== true) return { decision: 'unavailable', reason: verdict.reason }
  const head = verdict.text.trimStart().slice(0, 4).toUpperCase()
  // Only an explicit PASS/FAIL counts. A judge that answers something else has
  // not judged: looping on that would burn rounds against a non-answer.
  if (!head.startsWith('PASS') && !head.startsWith('FAIL')) {
    return { decision: 'unavailable', reason: `审查模型未按 PASS/FAIL 回答：${verdict.text.slice(0, 80)}` }
  }
  return {
    decision: head.startsWith('PASS') ? 'pass' : 'fail',
    text: verdict.text.replace(/^\s*(PASS|FAIL)\b/iu, '').trim(),
    via: verdict.via,
  }
}
