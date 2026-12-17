/**
 * Port discovery: the OS-output parsers, the probe-order builder, and a scan
 * that finds an engine sitting on a port nobody hard-coded.
 *
 *   node test/ports.mjs
 */

import http from 'node:http'

import { parseNetstat, parseProcNetTcp, parseLsof, collectPorts, dropEphemeral, listListeningPorts } from '../src/ports.js'
import { scan, ollamaEnvPorts, candidatePorts } from '../src/scan.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()))
}

// --- Windows netstat ---------------------------------------------------------

const netstat = [
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       12345',
  '  TCP    127.0.0.1:8001         0.0.0.0:0              LISTENING       6789',
  '  TCP    [::]:11434             [::]:0                 LISTENING       12345',
  '  TCP    127.0.0.1:52000        127.0.0.1:443          ESTABLISHED     999',
  '  UDP    0.0.0.0:500            *:*                                    111',
].join('\r\n')

check('netstat: 提取监听端口', same(parseNetstat(netstat), [11434, 8001, 11434]), JSON.stringify(parseNetstat(netstat)))
check('netstat: 忽略 ESTABLISHED 与 UDP', !parseNetstat(netstat).includes(52000) && !parseNetstat(netstat).includes(500))
check('netstat: 空输入返回空', same(parseNetstat(''), []))

// --- Linux /proc/net/tcp -----------------------------------------------------

const procNetTcp = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0100007F:2CAA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1',
  '   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1',
  '   2: 0100007F:C350 0100007F:01BB 01 00000000:00000000 00:00000000 00000000  1000        0 333 1',
].join('\n')

check('/proc/net/tcp: 十六进制端口还原', same(parseProcNetTcp(procNetTcp), [11434, 8080]), JSON.stringify(parseProcNetTcp(procNetTcp)))
check('/proc/net/tcp: 跳过非 LISTEN 状态', !parseProcNetTcp(procNetTcp).includes(50000))

// --- macOS lsof --------------------------------------------------------------

const lsof = ['p123', 'n127.0.0.1:11434', 'n*:8080', 'n[::1]:8000', 'p456'].join('\n')
check('lsof: 解析各类地址形态', same(parseLsof(lsof), [11434, 8080, 8000]), JSON.stringify(parseLsof(lsof)))

// --- collectPorts ------------------------------------------------------------

check('collectPorts: 过滤系统端口与非法值', same(collectPorts([[80, 443, 11434, -1, 'x', 70000]]), [11434]))
check('collectPorts: 去重且保留先后顺序', same(collectPorts([[8001], [11434, 8001]]), [8001, 11434]))
check('collectPorts: 超出上限即截断', collectPorts([[9000, 9001, 9002, 9003, 9004]], 3).length === 3)
check('collectPorts: 忽略非数组输入', same(collectPorts([undefined, null, [11434]]), [11434]))
check('collectPorts: 保留高段端口（显式配置不受限）', same(collectPorts([[50000]]), [50000]))

// --- 临时端口隔离 -----------------------------------------------------------

check('dropEphemeral: 剔除 49152 及以上', same(dropEphemeral([11434, 49151, 49152, 50000, 65535]), [11434, 49151]))
check('dropEphemeral: 空数组不变', same(dropEphemeral([]), []))

// --- OLLAMA_HOST ------------------------------------------------------------

check('OLLAMA_HOST: 纯 host:port', same(ollamaEnvPorts({ OLLAMA_HOST: '127.0.0.1:11500' }), [11500]))
check('OLLAMA_HOST: 带协议前缀', same(ollamaEnvPorts({ OLLAMA_HOST: 'http://127.0.0.1:11501' }), [11501]))
check('OLLAMA_HOST: 缺端口或为空时忽略', same(ollamaEnvPorts({ OLLAMA_HOST: '127.0.0.1' }), []) && same(ollamaEnvPorts({}), []))

// --- 探测顺序 ----------------------------------------------------------------

check(
  'candidatePorts: 已知端口在前、动态端口在后',
  same(candidatePorts([[11434], [11500]]), [11434, 11500]),
)

// --- 跨平台收集不抛错 --------------------------------------------------------

const brokenRun = async () => {
  throw new Error('netstat missing')
}
const collected = await listListeningPorts({ platform: 'win32', run: brokenRun })
check('listListeningPorts: 命令失败时返回空数组', same(collected, []), JSON.stringify(collected))

const fakeLinux = await listListeningPorts({
  platform: 'linux',
  read: async () => procNetTcp,
})
check('listListeningPorts: Linux 读取 /proc 解析成功', same(fakeLinux, [11434, 8080]), JSON.stringify(fakeLinux))

const noisyNetstat = [
  '  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       1',
  '  TCP    127.0.0.1:49664        0.0.0.0:0              LISTENING       2',
  '  TCP    127.0.0.1:56552        0.0.0.0:0              LISTENING       3',
].join('\r\n')
const quiet = await listListeningPorts({ platform: 'win32', run: async () => noisyNetstat })
check('listListeningPorts: 枚举结果已剔除临时端口段', same(quiet, [11434]), JSON.stringify(quiet))

// --- 动态端口真的能被发现 ----------------------------------------------------

const dynamic = await listen((request, response) => {
  if (request.url === '/api/tags') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b', size: 4683087360, details: { family: 'qwen2', parameter_size: '7B' } }] }))
    return
  }
  response.writeHead(404)
  response.end()
})

const found = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'],
  env: {},
  discover: async () => [dynamic.port],
})
check('动态端口: 未硬编码的端口被识别为 Ollama', found.engines.length === 1 && found.engines[0].kind === 'ollama', JSON.stringify(found.engines))
check('动态端口: 模型信息解析正确', found.engines[0]?.models?.[0]?.id === 'qwen2.5-coder:7b')
await close(dynamic.server)

// --- 形状不符的端口不算引擎 --------------------------------------------------

const decoy = await listen((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ hello: 'world' }))
})
const decoyScan = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'], env: {}, discover: async () => [decoy.port] })
check('形状校验: 普通 JSON 服务不被误判为引擎', decoyScan.engines.length === 0, JSON.stringify(decoyScan.engines))
await close(decoy.server)

// --- 显式端口时不做系统探测 --------------------------------------------------

let discovered = false
await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'],
  ollamaPorts: [11434],
  llamacppPorts: [8080],
  discover: async () => {
    discovered = true
    return []
  },
})
check('显式端口: 跳过系统端口枚举', discovered === false)

// --- 探不准的风险点 ----------------------------------------------------------

// Ollama 同时提供 /api/tags 与 /v1/models。若 tags 超时而 v1 回了，就不能凭 v1
// 就判成 llama.cpp——用 /api/version 分辨，否则 clean.js 的 Ollama 卸载路径用不上。
const ollamaLikePort = await listen((request, response) => {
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
const ollamaLike = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'], env: {}, discover: async () => [ollamaLikePort.port] })
check('形状校验: 仅 /v1/models 命中时用 /api/version 认定为 Ollama', ollamaLike.engines[0]?.kind === 'ollama', JSON.stringify(ollamaLike.engines))
await close(ollamaLikePort.server)

// 真 llama.cpp 不实现 /api/version，应仍然判成 llamacpp。
const llamaLikePort = await listen((request, response) => {
  if (request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: [] }))
    return
  }
  response.writeHead(404)
  response.end()
})
const llamaLike = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'], env: {}, discover: async () => [llamaLikePort.port] })
check('形状校验: 无 /api/version 的端口判为 llama.cpp', llamaLike.engines[0]?.kind === 'llamacpp', JSON.stringify(llamaLike.engines))
await close(llamaLikePort.server)

// --- 枚举失败不能拖垮扫描 ----------------------------------------------------

const survived = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'],
  env: {},
  discover: async () => {
    throw new Error('netstat exploded')
  },
})
check('容错: 端口枚举抛错时仍返回结果而不抛异常', Array.isArray(survived.engines) && survived.engines.length === 0)

// --- 已知端口与动态端口的超时差异 ------------------------------------------------

// 回归着守：曾把已知端口的 700ms 也降到 400ms，结果“冷启动但活着”的 Ollama
// 会被当成不存在。这里用一个 500ms 才回 /api/tags 的服务区分两种预算。
const slowPort = await listen((request, response) => {
  if (request.url === '/api/tags') {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ models: [{ name: 'cold-start:latest' }] }))
    }, 500)
    return
  }
  response.writeHead(404)
  response.end()
})

const asKnown = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'], ollamaPorts: [slowPort.port], llamacppPorts: [] })
check('超时预算: 显式配置的端口用长预算，慢引擎仍能发现', asKnown.engines.length === 1, JSON.stringify(asKnown.engines))

const asDynamic = await scan('127.0.0.1', {
  only: ['ollama', 'llamacpp'], env: {}, discover: async () => [slowPort.port] })
check('超时预算: 动态端口用短预算，慢引擎不拖慢整轮扫描', asDynamic.engines.length === 0, JSON.stringify(asDynamic.engines))
await close(slowPort.server)

console.log(failed === 0 ? '\n全部通过' : `\n失败 ${failed} 项`)
process.exitCode = failed === 0 ? 0 : 1
