/**
 * Offline tests for residency: what is loaded, what to unload first, and how
 * cleaning picks its targets. All network is a stub — no Ollama required.
 *
 *   node test/residency.mjs
 */
import { evict, evictionOrder, listResident } from '../src/residency.js'
import { cleanAll } from '../src/clean.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

const calls = []
const stubFetch = handler => {
  calls.length = 0
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body === undefined ? null : JSON.parse(init.body)
    calls.push({ url: String(url), method: init.method ?? 'GET', body })
    const reply = handler(String(url), init, body) ?? { status: 404, body: null }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: async () => (reply.body === null ? '' : JSON.stringify(reply.body)),
      json: async () => reply.body,
    }
  }
}

const ollama = { kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: [] }

// --- 驻留查询 ----
stubFetch((url) => {
  if (url.endsWith('/api/ps')) {
    return { status: 200, body: { models: [
      { name: 'llama3.1:8b', size: 5_000_000_000, size_vram: 4_200_000_000, expires_at: '2026-12-17T10:00:00Z' },
      { name: 'qwen2.5:7b', size: 4_000_000_000, size_vram: 3_900_000_000, expires_at: '2026-12-17T09:00:00Z' },
    ] } }
  }
  return { status: 404, body: null }
})

{
  const live = await listResident(ollama)
  check('查询走 /api/ps', calls[0]?.url.endsWith('/api/ps') === true, calls[0]?.url)
  check('解析出两个驻留模型', live.ok === true && live.models.length === 2, JSON.stringify(live.models.map(m => m.name)))
  check('显存字节被保留', live.models[0].vramBytes === 4_200_000_000, String(live.models[0].vramBytes))
  check('到期时间被保留', live.models[0].expiresAt === '2026-12-17T10:00:00Z')
}

// --- 不支持的行为如实返回 ----
{
  calls.length = 0
  const live = await listResident({ kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080' })
  check('llama.cpp 不打接口', calls.length === 0, String(calls.length))
  check('llama.cpp 如实报不支持', live.ok === false && /没有驻留查询接口/u.test(live.reason), live.reason)
}

// --- 查询失败 ----
stubFetch(() => ({ status: 500, body: { error: 'boom' } }))
{
  const live = await listResident(ollama)
  check('HTTP 500 如实失败', live.ok === false && /500/u.test(live.reason), live.reason)
  const report = await evict(ollama)
  check('查询失败时 evict 不硬卸', report.ok === false && report.unloaded.length === 0)
}

// --- 卸载顺序：LRU 在前 ----
{
  const models = [
    { name: 'a', vramBytes: 1_000, sizeBytes: 1_000, expiresAt: '2026-12-17T12:00:00Z' },
    { name: 'b', vramBytes: 9_000, sizeBytes: 9_000, expiresAt: '2026-12-17T10:00:00Z' },
    { name: 'c', vramBytes: 5_000, sizeBytes: 5_000, expiresAt: '2026-12-17T10:00:00Z' },
  ]
  const order = evictionOrder(models).map(m => m.name)
  check('最早到期先卸', order[0] === 'b', order.join(','))
  check('同到期时显存大的先卸', order.join(',') === 'b,c,a', order.join(','))
  check('keep 名单被排除', evictionOrder(models, ['b']).map(m => m.name).join(',') === 'c,a')
}

// --- 够用就停 ----
stubFetch((url) => {
  if (url.endsWith('/api/ps')) {
    return { status: 200, body: { models: [
      { name: 'big', size: 9_000, size_vram: 9_000, expires_at: '2026-12-17T10:00:00Z' },
      { name: 'small', size: 1_000, size_vram: 1_000, expires_at: '2026-12-17T11:00:00Z' },
    ] } }
  }
  return { status: 200, body: {} }
})
{
  const report = await evict(ollama, { neededBytes: 1_000 })
  check('只卸到够用为止', report.unloaded.length === 1 && report.unloaded[0].model === 'big', JSON.stringify(report.unloaded))
  check('累计释放字节正确', report.freedBytes === 9_000, String(report.freedBytes))
  check('卸载用 keep_alive=0', calls.some(c => c.url.endsWith('/api/generate') && c.body?.keep_alive === 0))
  check('剩余驻留如实返回', report.remaining.length === 1 && report.remaining[0].name === 'small')
}

// --- 全清 ----
stubFetch((url) => {
  if (url.endsWith('/api/ps')) {
    return { status: 200, body: { models: [
      { name: 'one', size: 1_000, size_vram: 1_000, expires_at: '2026-12-17T10:00:00Z' },
      { name: 'two', size: 2_000, size_vram: 2_000, expires_at: '2026-12-17T11:00:00Z' },
    ] } }
  }
  return { status: 200, body: {} }
})
{
  const report = await evict(ollama, { neededBytes: 0 })
  check('全清卸载全部驻留', report.unloaded.length === 2, JSON.stringify(report.unloaded.map(r => r.model)))
  check('全清后无剩余', report.remaining.length === 0)
}

// --- 清理只用驻留名单 ----
stubFetch((url) => {
  if (url.endsWith('/api/ps')) {
    return { status: 200, body: { models: [{ name: 'loaded', size: 3_000, size_vram: 3_000, expires_at: '2026-12-17T10:00:00Z' }] } }
  }
  return { status: 200, body: {} }
})
{
  const engine = { kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: [{ id: 'loaded' }, { id: 'idle-a' }, { id: 'idle-b' }] }
  const cleaned = await cleanAll({ engines: [engine] })
  const unloaded = calls.filter(c => c.url.endsWith('/api/generate')).map(c => c.body.model)
  check('只卸载驻留模型', unloaded.join(',') === 'loaded', unloaded.join(','))
  check('不碰未加载的模型', !unloaded.includes('idle-a') && !unloaded.includes('idle-b'))
  check('清理结果覆盖驻留项', cleaned.results.length === 1 && cleaned.results[0].ok === true, JSON.stringify(cleaned.results))
}

// --- /api/ps 不可用时回退 ----
stubFetch((url) => {
  if (url.endsWith('/api/generate')) return { status: 200, body: {} }
  return { status: 404, body: null }
})
{
  const engine = { kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: [{ id: 'm1' }, { id: 'm2' }] }
  const cleaned = await cleanAll({ engines: [engine] })
  const unloaded = calls.filter(c => c.url.endsWith('/api/generate')).map(c => c.body.model)
  check('无 /api/ps 时回退到扫描名单', unloaded.join(',') === 'm1,m2', unloaded.join(','))
  check('回退结果仍然如实', cleaned.results.length === 2 && cleaned.results.every(r => r.ok === true))
}

// --- 驻留为空 ----
stubFetch((url) => (url.endsWith('/api/ps') ? { status: 200, body: { models: [] } } : { status: 200, body: {} }))
{
  const cleaned = await cleanAll({ engines: [{ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: [{ id: 'x' }] }] })
  check('无驻留时不下卸载请求', calls.filter(c => c.url.endsWith('/api/generate')).length === 0)
  check('无驻留时说明无需卸载', /无需卸载/u.test(cleaned.results[0]?.detail ?? ''), cleaned.results[0]?.detail)
}

console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
