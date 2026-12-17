/**
 * Local engine discovery: every adapter, probed over HTTP only.
 *
 * Nothing here is DSH-specific, so it stays valid across host versions.
 *
 * Ports come from four places, in priority order: caller overrides (tests and
 * explicit settings), the well-known defaults, `OLLAMA_HOST`, and finally
 * whatever the OS says is actually listening. That last part is what makes a
 * custom `--port` discoverable without asking the user to type it.
 *
 * Which engine answers is decided by the adapter registry: each port is offered
 * to every adapter in turn, and the response shape — not the status code —
 * decides. An arbitrary local web app answering 200 with `{"hello":"world"}` is
 * not an engine.
 *
 * @module src/scan.js
 */

import { ADAPTERS, probeAdapter } from './engines.js'
import { collectPorts, listListeningPorts } from './ports.js'

/** Dynamic ports get a short leash; a full sweep runs these in parallel. */
const PROBE_TIMEOUT_MS = 400
/**
 * Well-known and explicitly configured ports keep the older, longer budget: a
 * cold engine listing many models can easily take half a second to answer, and
 * timing out on the port we already know about would report "no engine" for the
 * one case the user can see with their own eyes.
 */
const KNOWN_TIMEOUT_MS = 700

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
  const match = /:(\d{1,5})\s*$/u.exec(raw)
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

/**
 * Discover a listening port via the OS.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {Promise<number[]>}
 */
async function discoverPorts(env = process.env) {
  const dynamic = await listListeningPorts()
  const known = new Set([...ADAPTERS.map(adapter => adapter.port), ...ollamaEnvPorts(env)])
  return dynamic.filter(port => !known.has(port))
}

/**
 * Offer one port to every adapter; first shape match wins.
 *
 * @param {string} host
 * @param {number} port
 * @param {number} timeoutMs
 * @param {import('./engines.js').EngineAdapter[]} [adapters]
 * @returns {Promise<{kind: string, baseUrl: string, capability: string, models: object[]}|null>}
 */
async function probePort(host, port, timeoutMs, adapters = ADAPTERS) {
  const baseUrl = `http://${host}:${port}`
  for (const adapter of adapters) {
    const result = await probeAdapter(adapter, baseUrl, timeoutMs)
    if (result.ok) {
      // `kind` may come from a tiebreaker, so the port is credited to the engine
      // that actually answered — not to the adapter that happened to match first.
      const kind = result.kind ?? adapter.id
      const owner = ADAPTERS.find(row => row.id === kind) ?? adapter
      return { kind, baseUrl, capability: owner.capability, models: result.models ?? [] }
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
 *   only?: string[],
 * }} [options] - port overrides and adapter subset for tests and explicit settings
 * @returns {Promise<{engines: object[], scannedAt: string}>}
 */
export async function scan(host = '127.0.0.1', options = {}) {
  const env = options.env ?? process.env
  const discover = options.discover ?? discoverPorts
  // `only` keeps a caller (or a test) from being surprised by whatever else the
  // machine happens to be running on a default port.
  const adapters = Array.isArray(options.only) && options.only.length > 0
    ? ADAPTERS.filter(adapter => options.only.includes(adapter.id))
    : ADAPTERS
  const overrides = [...(options.ollamaPorts ?? []), ...(options.llamacppPorts ?? [])]
  const fixed = options.ollamaPorts !== undefined && options.llamacppPorts !== undefined

  let dynamic = []
  if (!fixed) {
    try {
      dynamic = await discover(env)
    } catch {
      dynamic = []
    }
  }

  const ports = candidatePorts([overrides, ollamaEnvPorts(env), adapters.map(adapter => [adapter.port]), dynamic])
  const known = new Set([...overrides, ...ollamaEnvPorts(env), ...adapters.map(adapter => adapter.port)])

  const probed = await Promise.all(
    ports.map(async port => ({ port, engine: await probePort(host, port, known.has(port) ? KNOWN_TIMEOUT_MS : PROBE_TIMEOUT_MS, adapters) })),
  )

  // One engine per adapter: the earliest port in probe order that answered.
  const engines = []
  for (const adapter of adapters) {
    const hit = probed.find(row => row.engine?.kind === adapter.id)
    if (hit) engines.push(hit.engine)
  }

  return { engines, scannedAt: new Date().toISOString() }
}
