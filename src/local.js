/**
 * Local engine invocation.
 *
 * Two wires, one shape: Ollama talks `/api/chat`, llama.cpp talks the OpenAI
 * `/v1/chat/completions`. Both are asked for a non-streaming answer here — the
 * review loop needs a complete result to judge, and a half-stream judged as a
 * whole is exactly the failure mode this plugin exists to avoid.
 *
 * @module src/local.js
 */

const DEFAULT_TIMEOUT_MS = 180_000

function withTimeout(signal, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`本地模型超时（${timeoutMs}ms）`)), timeoutMs)
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted === true) onAbort()
  else signal?.addEventListener?.('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    },
  }
}

function pickText(body, kind) {
  if (kind === 'ollama') {
    const content = body?.message?.content
    return typeof content === 'string' ? content : ''
  }
  const content = body?.choices?.[0]?.message?.content
  return typeof content === 'string' ? content : ''
}

/**
 * Ask one local model for a complete answer.
 *
 * @param {{kind: string, baseUrl: string}} engine
 * @param {{model: string, prompt: string, signal?: AbortSignal, timeoutMs?: number, keepAlive?: string}} request
 * @returns {Promise<string>}
 */
export async function generateText(engine, { model, prompt, signal, timeoutMs = DEFAULT_TIMEOUT_MS, keepAlive }) {
  if (!engine || typeof engine.baseUrl !== 'string') throw new Error('本地引擎信息缺失')
  if (typeof model !== 'string' || model === '') throw new Error('没有选择本地模型')

  const budget = withTimeout(signal, timeoutMs)
  const url = engine.kind === 'ollama'
    ? `${engine.baseUrl}/api/chat`
    : `${engine.baseUrl}/v1/chat/completions`
  const payload = {
    model,
    messages: [{ role: 'user', content: prompt }],
    stream: false,
  }
  if (engine.kind === 'ollama') {
    payload.options = { temperature: 0.2 }
    // Explicit residency window instead of Ollama's default: the caller decides
    // how long a model holds VRAM after this turn. Invalid values are dropped
    // rather than sent, so Ollama's own default applies.
    if (typeof keepAlive === 'string' && /^-?\d+(?:\.\d+)?(?:ms|s|m|h)$/u.test(keepAlive.trim())) {
      payload.keep_alive = keepAlive.trim()
    }
  } else {
    payload.temperature = 0.2
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: budget.signal,
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`${engine.kind} 返回 ${response.status}：${detail}`)
    }
    const body = await response.json().catch(() => null)
    const text = pickText(body, engine.kind)
    if (text === '') throw new Error(`${engine.kind} 返回了空内容`)
    return text
  } finally {
    budget.done()
  }
}
