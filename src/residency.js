/**
 * Which models are resident, and which one should go first.
 *
 * ComfyUI's `free_memory()` does three things our plugin also needs and did not
 * have: it enumerates what is actually *resident* (not what is merely
 * installed), it unloads the least-recently-used candidates first, and it stops
 * as soon as enough memory is free instead of dropping everything.
 *
 * Ollama exposes exactly the state that makes this possible — `/api/ps` lists
 * resident models with `size_vram` and `expires_at`, and `keep_alive: 0` unloads
 * one. llama.cpp has neither, so the honest answer there stays "no such API".
 *
 * @module src/residency.js
 */

const DEFAULT_TIMEOUT_MS = 4000

async function callJson(url, init, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`超时 ${timeoutMs}ms`)), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    const text = (await response.text().catch(() => '')).slice(0, 300)
    let body = null
    try {
      body = text === '' ? null : JSON.parse(text)
    } catch {
      body = null
    }
    return { ok: response.ok, status: response.status, body, text }
  } catch (error) {
    return { ok: false, status: 0, body: null, text: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

function normalize(row) {
  const size = Number(row?.size)
  const vram = Number(row?.size_vram)
  return {
    name: String(row?.name ?? row?.model ?? ''),
    // Bytes are what a memory decision needs; the raw fields are kept for display.
    sizeBytes: Number.isFinite(size) ? size : 0,
    vramBytes: Number.isFinite(vram) ? vram : 0,
    expiresAt: typeof row?.expires_at === 'string' ? row.expires_at : '',
  }
}

/**
 * Models currently holding memory in one engine.
 *
 * @param {{kind: string, baseUrl: string}} engine
 * @returns {Promise<{ok: boolean, models: object[], reason?: string}>}
 */
export async function listResident(engine, { timeoutMs } = {}) {
  if (engine?.kind !== 'ollama') {
    return { ok: false, models: [], reason: 'llama.cpp 没有驻留查询接口' }
  }
  const result = await callJson(`${engine.baseUrl}/api/ps`, {}, timeoutMs)
  if (!result.ok) {
    return { ok: false, models: [], reason: `HTTP ${result.status} ${result.text}`.trim() }
  }
  const rows = Array.isArray(result.body?.models) ? result.body.models : []
  return { ok: true, models: rows.map(normalize).filter(model => model.name !== '') }
}

/**
 * Eviction order: nearest expiry first (least recently used), then the model
 * that frees the most VRAM. Same intent as ComfyUI's
 * `sorted(can_unload)` — reclaim the cheapest-to-lose memory first.
 *
 * @param {object[]} models rows from {@link listResident}
 * @param {string[]} [keep] model names that must stay resident
 */
export function evictionOrder(models, keep = []) {
  const hold = new Set(keep.map(name => String(name)))
  return models
    .filter(model => !hold.has(model.name))
    .slice()
    .sort((a, b) => {
      const ax = a.expiresAt === '' ? '9999' : a.expiresAt
      const bx = b.expiresAt === '' ? '9999' : b.expiresAt
      if (ax !== bx) return ax < bx ? -1 : 1
      return b.vramBytes - a.vramBytes
    })
}

async function unloadOne(engine, name, timeoutMs) {
  // keep_alive: 0 with an empty prompt is Ollama's documented "unload now".
  return callJson(`${engine.baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: name, keep_alive: 0, prompt: '' }),
  }, timeoutMs)
}

/**
 * Free memory by unloading resident models, least recently used first, and stop
 * once `neededBytes` is reclaimed.
 *
 * @param {{kind: string, baseUrl: string}} engine
 * @param {{neededBytes?: number, keep?: string[], timeoutMs?: number}} [options]
 *        `neededBytes: 0` means "unload everything" (the clean-all case).
 */
export async function evict(engine, { neededBytes = 0, keep = [], timeoutMs } = {}) {
  const resident = await listResident(engine, { timeoutMs })
  if (resident.ok !== true) {
    return { ok: false, reason: resident.reason ?? '无法查询驻留模型', unloaded: [], freedBytes: 0, remaining: [] }
  }

  const unloaded = []
  let freedBytes = 0
  for (const model of evictionOrder(resident.models, keep)) {
    if (neededBytes > 0 && freedBytes >= neededBytes) break
    const result = await unloadOne(engine, model.name, timeoutMs)
    const freed = result.ok ? (model.vramBytes || model.sizeBytes) : 0
    freedBytes += freed
    unloaded.push({
      model: model.name,
      ok: result.ok,
      freedBytes: freed,
      detail: result.ok ? 'unloaded' : `HTTP ${result.status} ${result.text}`.trim(),
    })
  }

  const held = new Set(unloaded.filter(row => row.ok).map(row => row.model))
  return {
    ok: true,
    unloaded,
    freedBytes,
    remaining: resident.models.filter(model => !held.has(model.name)),
  }
}
