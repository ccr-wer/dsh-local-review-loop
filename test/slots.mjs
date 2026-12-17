/**
 * Offline tests for llama.cpp KV clearing — the half of the clean logic that
 * drops context without touching weights.
 *
 *   node test/slots.mjs
 */
import { cleanAll, clearLlamaKv } from '../src/clean.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

const calls = []
const stub = handler => {
  calls.length = 0
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    calls.push({ url: target, method: init.method ?? 'GET' })
    const reply = handler(target, init) ?? { status: 404, body: null }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: async () => (reply.body === null ? '' : JSON.stringify(reply.body)),
    }
  }
}

const engine = { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', models: [{ id: 'qwen2.5-7b' }] }

// --- 正常清理两个槽位 ---
stub(url => (url.endsWith('/slots')
  ? { status: 200, body: [{ id: 0, is_processing: false }, { id: 1, is_processing: false }] }
  : { status: 200, body: {} }))
{
  const kv = await clearLlamaKv(engine)
  const erases = calls.filter(c => c.url.includes('action=erase'))
  check('列出槽位走 /slots', calls[0].url.endsWith('/slots'))
  check('每个空闲槽位都被清', erases.length === 2 && kv.cleared === 2, JSON.stringify(erases.map(c => c.url)))
  check('erase 用 POST', erases.every(c => c.method === 'POST'))
  check('结果标记成功', kv.ok === true && kv.slots === 2, JSON.stringify(kv))
  check('说明里写明权重保留', /权重保留/u.test(kv.detail), kv.detail)
}

// --- 正在生成的槽位跳过 ---
stub(url => (url.endsWith('/slots')
  ? { status: 200, body: [{ id: 0, is_processing: true }, { id: 1, is_processing: false }] }
  : { status: 200, body: {} }))
{
  const kv = await clearLlamaKv(engine)
  const erased = calls.filter(c => c.url.includes('action=erase')).map(c => c.url)
  check('跳过正在生成的槽位', erased.length === 1 && erased[0].includes('/slots/1'), erased.join(','))
  check('跳过的槽位被说明', /跳过/u.test(kv.detail) && kv.detail.includes('0'), kv.detail)
  check('部分清理仍算成功', kv.ok === true && kv.cleared === 1)
}

// --- 未开放 /slots ---
for (const status of [404, 501]) {
  stub(() => ({ status, body: null }))
  const kv = await clearLlamaKv(engine)
  check(`HTTP ${status} 判定不可用`, kv.ok === false && kv.cleared === 0, JSON.stringify(kv))
  check(`HTTP ${status} 不发 erase`, calls.filter(c => c.url.includes('action=erase')).length === 0)
  check(`HTTP ${status} 提示 --slots`, /--slots/u.test(kv.detail), kv.detail)
  check(`HTTP ${status} 说明什么都没动`, /权重与 KV 都未动/u.test(kv.detail), kv.detail)
}

// --- 空槽位表 ---
stub(() => ({ status: 200, body: [] }))
{
  const kv = await clearLlamaKv(engine)
  check('空槽位表如实说明', kv.ok === true && kv.cleared === 0 && /没有可清理的槽位/u.test(kv.detail), kv.detail)
}

// --- 槽位字段缺失时用索引 ---
stub(url => (url.endsWith('/slots')
  ? { status: 200, body: [{ is_processing: false }, { id_slot: 7, is_processing: false }] }
  : { status: 200, body: {} }))
{
  await clearLlamaKv(engine)
  const erased = calls.filter(c => c.url.includes('action=erase')).map(c => c.url)
  check('缺失 id 时按索引清', erased.some(u => u.includes('/slots/0')), erased.join(','))
  check('id_slot 字段也被识别', erased.some(u => u.includes('/slots/7')), erased.join(','))
}

// --- erase 失败 ---
stub(url => {
  if (url.endsWith('/slots')) return { status: 200, body: [{ id: 0, is_processing: false }] }
  return { status: 500, body: null }
})
{
  const kv = await clearLlamaKv(engine)
  check('erase 失败如实上报', kv.ok === false && /失败/u.test(kv.detail), kv.detail)
  check('失败时 cleared 不计入', kv.cleared === 0, String(kv.cleared))
}

// --- cleanAll 分派 ---
stub(url => (url.endsWith('/slots')
  ? { status: 200, body: [{ id: 0, is_processing: false }] }
  : { status: 200, body: {} }))
{
  const cleaned = await cleanAll({ engines: [engine] })
  check('cleanAll 对 llama.cpp 走 KV 路径', cleaned.results.length === 1 && cleaned.results[0].ok === true, JSON.stringify(cleaned.results))
  check('清理结果说明是清 KV', /KV/u.test(cleaned.results[0].detail), cleaned.results[0].detail)
}

stub(() => ({ status: 501, body: null }))
{
  const cleaned = await cleanAll({ engines: [engine] })
  const row = cleaned.results[0]
  check('无槽位接口时如实失败', row.ok === false, JSON.stringify(row))
  check('失败说明提到 llama.cpp 与重启', /llama\.cpp/u.test(row.detail) && /重启/u.test(row.detail), row.detail)
}

console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
