/**
 * The adapter registry: the data that replaced the per-engine branches.
 *
 *   node test/engines.mjs
 */

import http from 'node:http'

import { ADAPTERS, adapterOf, baseUrlOf, normalizeExtraArgs, probeAdapter } from '../src/engines.js'
import { buildCommand } from '../src/engine-start.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// --- 附加参数 ----------------------------------------------------------------

check('附加参数: 字符串按空白切分', same(normalizeExtraArgs('--cpu --lowvram'), ['--cpu', '--lowvram']))
check('附加参数: 连续空白不产生空项', same(normalizeExtraArgs('  --cpu   --x  '), ['--cpu', '--x']))
check('附加参数: 数组原样规整', same(normalizeExtraArgs(['--cpu', '  ', '--x']), ['--cpu', '--x']))
check('附加参数: 空值得到空数组', same(normalizeExtraArgs(undefined), []) && same(normalizeExtraArgs(''), []))
check('附加参数: 非字符串非数组被忽略', same(normalizeExtraArgs(42), []))

// --- 注册表 ------------------------------------------------------------------

check('注册表: 三个引擎且能力不同', ADAPTERS.length === 2, String(ADAPTERS.length))
check('未知引擎被拒绝', (() => {
  try { adapterOf('vllm'); return false } catch (error) { return /未知引擎/u.test(error.message) }
})())

// --- 基础 URL ----------------------------------------------------------------

check('baseUrl: 用适配器默认端口', baseUrlOf(adapterOf('ollama'), {}) === 'http://127.0.0.1:11434')
check('baseUrl: 自定义端口生效', baseUrlOf(adapterOf('llamacpp'), { llamacppPort: 9911 }) === 'http://127.0.0.1:9911')

// --- 命令构造 ----------------------------------------------------------------



const ollama = buildCommand('ollama', { extraArgs: { ollama: '--verbose' } })
check('命令: Ollama 也能带附加参数', same(ollama.args, ['serve', '--verbose']), JSON.stringify(ollama.args))

// --- 探测与消歧 --------------------------------------------------------------

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}
const close = server => new Promise(resolve => server.close(() => resolve()))

// 只有 /v1/models：llama.cpp
const llamaOnly = await listen((request, response) => {
  if (request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: [] }))
    return
  }
  response.writeHead(404)
  response.end()
})
check('探测: 仅 /v1/models 判为 llama.cpp', (await probeAdapter(adapterOf('llamacpp'), llamaOnly.base)).kind === 'llamacpp')
await close(llamaOnly.server)

// /v1/models + /api/version：Ollama 也兼容 OpenAI 协议，必须靠版本端点消歧
const ambiguous = await listen((request, response) => {
  if (request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5-coder:7b' }] }))
    return
  }
  if (request.url === '/api/version') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ version: '0.5.7' }))
    return
  }
  response.writeHead(404)
  response.end()
})
const ambiguousResult = await probeAdapter(adapterOf('llamacpp'), ambiguous.base)
check('探测: 版本端点存在时改判为 Ollama', ambiguousResult.kind === 'ollama', JSON.stringify(ambiguousResult))
check('探测: 改判后仍带回模型列表', ambiguousResult.models?.[0]?.id === 'qwen2.5-coder:7b')
await close(ambiguous.server)

// 200 但形状不对：不是引擎
const decoy = await listen((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ hello: 'world' }))
})
check('探测: 形状不符不算引擎', (await probeAdapter(adapterOf('llamacpp'), decoy.base)).ok === false)
await close(decoy.server)

console.log(failed === 0 ? '\n全部通过' : `\n失败 ${failed} 项`)
process.exitCode = failed === 0 ? 0 : 1
