/**
 * Local engine discovery: Ollama and llama.cpp, probed over HTTP only.
 *
 * Nothing here is DSH-specific, so it stays valid across host versions.
 *
 * Ports come from three places, in priority order: caller overrides (tests and
 * explicit settings), the well-known defaults, and finally whatever the OS says
 * is actually listening. That last part is what makes a custom
 * `OLLAMA_HOST=127.0.0.1:11500` or `llama-server --port 8001` discoverable
 * without asking the user to type a port.
 *
 * @module src/scan.js
 */

import { collectPorts, listListeningPorts } from './ports.js'

const OLLAMA_PORTS = [11434]
const LLAMACPP_PORTS = [8080, 8081, 8000, 1234, 5000]
/** Dynamic ports get a short leash; a full sweep runs these in parallel. */
const PROBE_TIMEOUT_MS = 400
/**
 * Well-known and explicitly configured ports keep the older, longer budget: a
 * cold Ollama listing many models can easily take half a second to answer
 * /api/tags, and timing out on the port we already know about would report "no
 * engine" for the one case the user can see with their own eyes.
 */
const KNOWN_TIMEOUT_MS = 700

async function getJson(url, timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) return { ok: false, status: response.status }
    return { ok: true, body: await response.json() }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Port named by `OLLAMA_HOST`, which accepts `127.0.0.1:11500` as well as
 * `http://127.0.0.1:11500`. Anything unparseable is ignored.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {number[]}
 */
export function ollamaEnvPorts(env = {}) {
  const raw = String(env.OLLAMA_HOST ?? '').trim()
  if (raw === '') return []
  const match = /:(\d{1,5})\s*$/.exec(raw)
  if (!match) return []
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? [port] : []
}

/**
 * Build one probe order: known ports first, then dynamic ones, de-duplicated
 * and capped.
 *
 * @param {Array<number[]|undefined>} lists
 * @returns {number[]}
 */
export function candidatePorts(lists) {
  return collectPorts(lists)
}

function toModels(rows) {
  return rows
    .map(row => ({
      id: String(row?.name ?? row?.model ?? row?.id ?? ''),
      sizeBytes: Number(row?.size ?? 0) || 0,
      family: row?.details?.family ?? '',
      parameters: row?.details?.parameter_size ?? '',
    }))
    .filter(row => row.id !== '')
}

/**
 * Discover a listening port via the OS.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {Promise<number[]>}
 */
async function discoverPorts(env = process.env) {
  const dynamic = await listListeningPorts()
  // A port already covered by the defaults adds nothing but a duplicate probe.
  const known = new Set([...OLLAMA_PORTS, ...LLAMACPP_PORTS, ...ollamaEnvPorts(env)])
  return dynamic.filter(port => !known.has(port))
}

/**
 * Probe one port for both protocols.
 *
 * The response shape is the acceptance test, not the status code: an arbitrary
 * local web app answering 200 with `{"hello":"world"}` is not an engine.
 *
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<{kind: string, baseUrl: string, models: object[]}|null>}
 */
async function probePort(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  const base = `http://${host}:${port}`

  const tags = await getJson(`${base}/api/tags`, timeoutMs)
  if (tags.ok && Array.isArray(tags.body?.models)) {
    return { kind: 'ollama', baseUrl: base, models: toModels(tags.body.models) }
  }

  const listed = await getJson(`${base}/v1/models`, timeoutMs)
  if (listed.ok) {
    // llama-server answers /v1/models even with no GGUF loaded; an empty list is
    // still a live engine, which is what the settings page needs to know.
    const rows = Array.isArray(listed.body?.data) ? listed.body.data : Array.isArray(listed.body) ? listed.body : null
    if (rows !== null) {
      // Ollama speaks /v1/models too, so a v1 hit alone proves nothing about the
      // kind. That only matters when /api/tags timed out or was slow — in which
      // case asking for the version settles it before we hand this port to
      // clean.js, whose unload path is Ollama-only.
      const version = await getJson(`${base}/api/version`, timeoutMs)
      const isOllama = version.ok && typeof version.body?.version === 'string'
      return { kind: isOllama ? 'ollama' : 'llamacpp', baseUrl: base, models: toModels(rows) }
    }
  }

  return null
}

/**
 * @param {string} [host]
 * @param {{
 *   ollamaPorts?: number[],
 *   llamacppPorts?: number[],
 *   discover?: (env: Record<string, string|undefined>) => Promise<number[]>,
 *   env?: Record<string, string|undefined>,
 * }} [options] - port overrides for tests and explicit settings
 * @returns {Promise<{engines: object[], scannedAt: string}>}
 */
export async function scan(host = '127.0.0.1', options = {}) {
  const env = options.env ?? process.env
  const discover = options.discover ?? discoverPorts
  const fixed = options.ollamaPorts !== undefined && options.llamacppPorts !== undefined

  let dynamic = []
  if (!fixed) {
    try {
      dynamic = await discover(env)
    } catch {
      dynamic = []
    }
  }

  const ollamaPorts = candidatePorts([options.ollamaPorts ?? [], ollamaEnvPorts(env), OLLAMA_PORTS, dynamic])
  const llamacppPorts = candidatePorts([options.llamacppPorts ?? [], LLAMACPP_PORTS, dynamic])
  const ports = candidatePorts([ollamaPorts, llamacppPorts])
  const known = new Set([
    ...OLLAMA_PORTS,
    ...LLAMACPP_PORTS,
    ...ollamaEnvPorts(env),
    ...(options.ollamaPorts ?? []),
    ...(options.llamacppPorts ?? []),
  ])

  const probed = await Promise.all(
    ports.map(async port => ({ port, engine: await probePort(host, port, known.has(port) ? KNOWN_TIMEOUT_MS : PROBE_TIMEOUT_MS) })),
  )
  const byPort = new Map(probed.map(row => [row.port, row.engine]))

  const pick = (kind, order) => {
    for (const port of order) {
      const engine = byPort.get(port)
      if (engine?.kind === kind) return engine
    }
    return null
  }

  const engines = [pick('ollama', ollamaPorts), pick('llamacpp', llamacppPorts)].filter(engine => engine !== null)

  return { engines, scannedAt: new Date().toISOString() }
}
