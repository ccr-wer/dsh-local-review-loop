/**
 * Local KV-cache release.
 *
 * Requirement from the handoff: clean *everything*, because the local KV cache
 * cannot be attributed to one task. Ollama exposes that as "unload the model,
 * drop keep-alive"; llama.cpp has no per-request cache handle, so the honest
 * answer is to say so instead of pretending a clean happened.
 *
 * @module src/clean.js
 */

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

async function cleanOllama(engine) {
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

function cleanLlamaCpp(engine) {
  return [{
    model: '*',
    ok: false,
    detail: 'llama.cpp 未提供卸载/清缓存接口，只能重启 llama-server；本插件不会擅自杀进程',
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
    else if (engine.kind === 'llamacpp') report.push(...cleanLlamaCpp(engine))
  }
  return { cleanedAt: new Date().toISOString(), scope: 'all', results: report }
}
