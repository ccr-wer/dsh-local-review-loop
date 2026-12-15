/**
 * Local engine discovery: Ollama and llama.cpp, probed over HTTP only.
 *
 * Nothing here is DSH-specific, so it stays valid across host versions.
 *
 * @module src/scan.js
 */

const OLLAMA_PORTS = [11434]
const LLAMACPP_PORTS = [8080, 8081, 8000, 1234, 5000]

async function getJson(url, timeoutMs = 700) {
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

async function probeOllama(host, ports) {
  for (const port of ports) {
    const base = `http://${host}:${port}`
    const tags = await getJson(`${base}/api/tags`)
    if (!tags.ok) continue
    const models = (tags.body?.models ?? [])
      .map(row => ({
        id: String(row?.name ?? row?.model ?? ''),
        sizeBytes: Number(row?.size ?? 0) || 0,
        family: row?.details?.family ?? '',
        parameters: row?.details?.parameter_size ?? '',
      }))
      .filter(row => row.id !== '')
    return { kind: 'ollama', baseUrl: base, models }
  }
  return null
}

async function probeLlamaCpp(host, ports) {
  for (const port of ports) {
    const base = `http://${host}:${port}`
    const listed = await getJson(`${base}/v1/models`)
    if (!listed.ok) continue
    const rows = Array.isArray(listed.body?.data) ? listed.body.data : []
    const models = rows
      .map(row => ({ id: String(row?.id ?? ''), sizeBytes: 0, family: '', parameters: '' }))
      .filter(row => row.id !== '')
    // llama-server answers /v1/models even with no GGUF loaded; an empty list is
    // still a live engine, which is what the settings page needs to know.
    return { kind: 'llamacpp', baseUrl: base, models }
  }
  return null
}

/**
 * @param {string} [host]
 * @param {{ollamaPorts?: number[], llamacppPorts?: number[]}} [ports] - overrides for tests
 * @returns {Promise<{engines: object[], scannedAt: string}>}
 */
export async function scan(host = '127.0.0.1', ports = {}) {
  const ollamaPorts = ports.ollamaPorts ?? OLLAMA_PORTS
  const llamaPorts = ports.llamacppPorts ?? LLAMACPP_PORTS
  const found = await Promise.all([probeOllama(host, ollamaPorts), probeLlamaCpp(host, llamaPorts)])
  return {
    engines: found.filter(engine => engine !== null),
    scannedAt: new Date().toISOString(),
  }
}
