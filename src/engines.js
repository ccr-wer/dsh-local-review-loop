/**
 * Engine adapters, as data.
 *
 * An engine is three things: how to recognise it over HTTP, what it can do, and
 * how to start it. This module is the only place those three live, so adding an
 * engine is a data entry — not a new `if (kind === ...)` in the scanner, the
 * settings page and the starter at once.
 *
 * Capability matters: `chat` engines answer completions, `image` engines answer
 * diffusion workflow requests. They are never interchangeable, and the router
 * picks by capability rather than by name.
 *
 * Safety: `start()` returns argv as an array and is never run through a shell.
 * The one place user input reaches argv is `extraArgs`, and it is split on
 * whitespace into separate array items, so a value can only ever be a flag —
 * never a command, a pipe or a redirection.
 *
 * @module src/engines
 */

/** What an engine can actually do. */
export const CAPABILITY = {
  chat: 'chat',
}

/**
 * @typedef {object} EngineAdapter
 * @property {string} id
 * @property {string} label
 * @property {'chat'} capability
 * @property {number} port                 default port
 * @property {string} urlKey               config key holding an explicit base URL
 * @property {string} portKey              config key holding a port override
 * @property {string} probePath            HTTP path that proves liveness
 * @property {(body: any) => boolean} accepts   response-shape check
 * @property {(body: any) => object[]} models
 * @property {(cfg: object, extra: string[]) => {bin: string, args: string[], cwd?: string}} start
 * @property {(cfg: object) => void} preflight
 * @property {number} timeoutMs            readiness budget
 */

/** Turn `"a b  c"` or `["a","b"]` into `["a","b"]`; never a shell string. */
export function normalizeExtraArgs(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(item => item !== '')
  if (typeof value !== 'string') return []
  return value.trim().split(/\s+/u).filter(item => item !== '')
}

function number(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** @type {EngineAdapter[]} */
export const ADAPTERS = [
  {
    id: 'ollama',
    label: 'Ollama',
    capability: CAPABILITY.chat,
    port: 11434,
    urlKey: 'ollamaUrl',
    portKey: 'ollamaPort',
    probePath: '/api/tags',
    accepts: body => Array.isArray(body?.models),
    models: body => (body?.models ?? [])
      .map(row => ({
        id: String(row?.name ?? row?.model ?? ''),
        sizeBytes: Number(row?.size ?? 0) || 0,
        family: row?.details?.family ?? '',
        parameters: row?.details?.parameter_size ?? '',
      }))
      .filter(row => row.id !== ''),
    start: (cfg, extra) => ({ bin: String(cfg.ollamaBin ?? '').trim() || 'ollama', args: ['serve', ...extra] }),
    preflight: () => {},
    timeoutMs: 20_000,
  },
  {
    id: 'llamacpp',
    label: 'llama.cpp',
    capability: CAPABILITY.chat,
    port: 8080,
    urlKey: 'llamacppUrl',
    portKey: 'llamacppPort',
    probePath: '/v1/models',
    // llama-server answers even with no GGUF loaded; an empty list is still a
    // live engine, which is what the settings page needs to know.
    accepts: body => Array.isArray(body?.data) || Array.isArray(body),
    // Ollama speaks /v1/models too. When its own tags endpoint is slow or
    // absent, the text still proves nothing about the kind — so ask the
    // Ollama-only version endpoint before claiming this port.
    deferTo: { id: 'ollama', path: '/api/version', accepts: body => typeof body?.version === 'string' },
    models: body => (Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [])
      .map(row => ({
        id: String(row?.id ?? row?.name ?? ''),
        sizeBytes: Number(row?.size ?? 0) || 0,
        family: row?.details?.family ?? '',
        parameters: row?.details?.parameter_size ?? '',
      }))
      .filter(row => row.id !== ''),
    start: (cfg, extra) => {
      const model = String(cfg.llamacppModel ?? '').trim()
      if (model === '') throw new Error('llama.cpp 需要先填写 gguf 模型路径')
      return {
        bin: String(cfg.llamacppBin ?? '').trim() || 'llama-server',
        args: ['-m', model, '--host', '127.0.0.1', '--port', String(number(cfg.llamacppPort, 8080)), ...extra],
      }
    },
    preflight: cfg => {
      const model = String(cfg.llamacppModel ?? '').trim()
      if (model === '') throw new Error('llama.cpp 需要先填写 gguf 模型路径')
      return { path: model, message: `gguf 文件不存在：${model}` }
    },
    timeoutMs: 20_000,
  },
]

/**
 * @param {string} id
 * @returns {EngineAdapter}
 */
export function adapterOf(id) {
  const adapter = ADAPTERS.find(row => row.id === id)
  if (!adapter) throw new Error(`未知引擎类型：${id}`)
  return adapter
}

/**
 * Base URL for an engine: an explicit URL wins, otherwise loopback + its port.
 *
 * @param {EngineAdapter} adapter
 * @param {Record<string, any>} [cfg]
 * @returns {string}
 */
export function baseUrlOf(adapter, cfg = {}) {
  const explicit = String(cfg[adapter.urlKey] ?? '').trim()
  if (explicit !== '') return explicit.replace(/\/+$/u, '')
  return `http://${cfg.host ?? '127.0.0.1'}:${number(cfg[adapter.portKey], adapter.port)}`
}

async function getJson(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` }
    return { ok: true, body: await response.json().catch(() => null) }
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Is this engine answering at this base URL?
 *
 * The response *shape* is the proof, not the status code: any local web app can
 * return 200, and a wrong `kind` sends the caller down the wrong unload path.
 *
 * @param {EngineAdapter} adapter
 * @param {string} baseUrl
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok: boolean, reason?: string, models?: object[]}>}
 */
export async function probeAdapter(adapter, baseUrl, timeoutMs = 4000) {
  const result = await getJson(`${baseUrl}${adapter.probePath}`, timeoutMs)
  if (!result.ok) return { ok: false, reason: result.reason }
  if (!adapter.accepts(result.body)) return { ok: false, reason: '响应形状不匹配' }

  // A shape two engines share proves nothing about the kind. The adapter that
  // owns the ambiguity names the tiebreaker, so this stays data-driven.
  if (adapter.deferTo) {
    const tiebreak = await getJson(`${baseUrl}${adapter.deferTo.path}`, timeoutMs)
    if (tiebreak.ok && adapter.deferTo.accepts(tiebreak.body)) {
      return { ok: true, kind: adapter.deferTo.id, models: adapter.models(result.body) }
    }
  }

  return { ok: true, kind: adapter.id, models: adapter.models(result.body) }
}
