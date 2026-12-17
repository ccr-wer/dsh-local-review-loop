/**
 * Local cache release, engine by engine.
 *
 * Requirement from the handoff: clean *everything*, because the local KV cache
 * cannot be attributed to one task. Each engine is cleaned with its own API —
 * and where no such API exists, the honest answer is to say so instead of
 * pretending a clean happened.
 *
 * @module src/clean.js
 */

import { evict, listResident } from './residency.js'

async function post(url, body, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    return { ok: response.ok, status: response.status, text: (await response.text().catch(() => '')).slice(0, 200) }
  } catch (error) {
    return { ok: false, status: 0, text: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

/** Like {@link post}, but keeps the parsed body: the slot list is JSON. */
async function request(url, init = {}, timeoutMs = 4000) {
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

async function cleanOllama(engine) {
  // Unload what is actually resident, not what happens to be installed: sending
  // keep_alive:0 for an idle model can make Ollama load it just to drop it.
  const resident = await listResident(engine)
  if (resident.ok === true) {
    if (resident.models.length === 0) return [{ model: '*', ok: true, detail: '没有驻留模型，无需卸载' }]
    const report = await evict(engine, { neededBytes: 0 })
    return report.unloaded.map(row => ({ model: row.model, ok: row.ok, detail: row.detail }))
  }

  // No /api/ps (older build or a proxy): fall back to the scanned list and say so.
  const results = []
  const models = engine.models.length > 0 ? engine.models.map(row => row.id) : []
  for (const model of models) {
    // keep_alive: 0 is the documented "unload now" signal.
    const result = await post(`${engine.baseUrl}/api/generate`, { model, keep_alive: 0, prompt: '' })
    results.push({ model, ok: result.ok, detail: result.ok ? 'unloaded' : `HTTP ${result.status} ${result.text}` })
  }
  if (models.length === 0) results.push({ model: '*', ok: true, detail: '没有已加载模型' })
  return results
}

/**
 * llama.cpp keeps KV cache per slot. Unlike Ollama it cannot unload weights, but
 * it can drop context — `/slots/{id}?action=erase` — which is exactly "clear the
 * cache, keep the model".
 *
 * The endpoint is not always present: builds without `--slots` answer 404/501, so
 * availability is probed instead of assumed. A slot that is mid-generation is
 * skipped — erasing it would corrupt somebody else's running request.
 *
 * @param {{kind: string, baseUrl: string}} engine
 * @returns {Promise<{ok: boolean, slots: number, cleared: number, detail: string}>}
 */
export async function clearLlamaKv(engine) {
  const listed = await request(`${engine.baseUrl}/slots`)
  if (listed.ok !== true) {
    return {
      ok: false,
      slots: 0,
      cleared: 0,
      detail: `llama.cpp 未开放槽位接口（HTTP ${listed.status}），需以 --slots 启动；权重与 KV 都未动`,
    }
  }

  const rows = Array.isArray(listed.body)
    ? listed.body
    : (Array.isArray(listed.body?.slots) ? listed.body.slots : [])
  if (rows.length === 0) return { ok: true, slots: 0, cleared: 0, detail: 'llama.cpp 没有可清理的槽位' }

  let cleared = 0
  const skipped = []
  const failures = []
  for (const [index, row] of rows.entries()) {
    const id = row?.id ?? row?.id_slot ?? index
    if (row?.is_processing === true) {
      skipped.push(id)
      continue
    }
    const erased = await request(`${engine.baseUrl}/slots/${encodeURIComponent(String(id))}?action=erase`, { method: 'POST' })
    if (erased.ok === true) cleared += 1
    else failures.push(`#${id} HTTP ${erased.status}`)
  }

  const parts = [`已清 ${cleared}/${rows.length} 个槽位的 KV（权重保留）`]
  if (skipped.length > 0) parts.push(`跳过正在生成的槽位 ${skipped.join('、')}`)
  if (failures.length > 0) parts.push(`失败 ${failures.join('、')}`)
  return { ok: failures.length === 0, slots: rows.length, cleared, detail: parts.join('；') }
}

async function cleanLlamaCpp(engine) {
  const kv = await clearLlamaKv(engine)
  if (kv.ok === true) {
    return [{ model: '*', ok: true, detail: kv.detail, baseUrl: engine.baseUrl }]
  }
  // No slot API: the honest answer stays "cannot clean here" — and it must name
  // llama.cpp, because that is what the user sees.
  return [{
    model: '*',
    ok: false,
    detail: `${kv.detail}；llama.cpp 没有卸载接口，要释放权重只能重启 llama-server，本插件不会擅自杀进程`,
    baseUrl: engine.baseUrl,
  }]
}

/**
 * Release caches for every discovered engine.
 * @param {{engines: object[]}} scanResult
 */
export async function cleanAll(scanResult) {
  const report = []
  for (const engine of scanResult?.engines ?? []) {
    if (engine.kind === 'ollama') report.push(...await cleanOllama(engine))
    else if (engine.kind === 'llamacpp') report.push(...await cleanLlamaCpp(engine))
  }
  return { cleanedAt: new Date().toISOString(), scope: 'all', results: report }
}
