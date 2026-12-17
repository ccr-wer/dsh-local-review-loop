/**
 * Offline tests: mock Ollama + llama.cpp, fake host objects, no DSH needed.
 *
 *   node test/run.mjs
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, chooseEngine, name as pluginName, version } from '../index.js'
import { cleanAll } from '../src/clean.js'
import { detect, BOOT_FILE, CONFIG_FILE, writeBoot } from '../src/kernel.js'
import { runLoop } from '../src/review.js'
import { scan } from '../src/scan.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

const unloaded = []
const ollama = await listen((req, res) => {
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ models: [
      { name: 'qwen2.5:7b', size: 4_000_000_000, details: { family: 'qwen2', parameter_size: '7B' } },
      { name: 'llama3.1:8b', size: 5_000_000_000, details: { family: 'llama', parameter_size: '8B' } },
    ] }))
    return
  }
  if (req.url === '/api/generate') {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => { unloaded.push(JSON.parse(body)); res.writeHead(200); res.end('{}') })
    return
  }
  res.writeHead(404); res.end()
})

const llamacpp = await listen((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'gguf-local' }] }))
    return
  }
  res.writeHead(404); res.end()
})

const scanned = await scan('127.0.0.1', { ollamaPorts: [ollama.port], llamacppPorts: [llamacpp.port], only: ['ollama', 'llamacpp'] })
check('scan 发现两台引擎', scanned.engines.length === 2, JSON.stringify(scanned.engines.map(e => e.kind)))
check('ollama 模型列出', scanned.engines.find(e => e.kind === 'ollama')?.models.length === 2)
check('llamacpp 模型列出', scanned.engines.find(e => e.kind === 'llamacpp')?.models[0]?.id === 'gguf-local')

const cleaned = await cleanAll(scanned)
check('清理覆盖全部模型', cleaned.scope === 'all' && cleaned.results.length === 3, JSON.stringify(cleaned.results.map(r => r.model)))
check('ollama 收到 keep_alive=0', unloaded.length === 2 && unloaded.every(row => row.keep_alive === 0))
check('llama.cpp 如实说明不可清', cleaned.results.some(r => r.ok === false && /llama\.cpp/u.test(r.detail)))

// 循环：第一轮 FAIL，第二轮 PASS
let calls = 0
const accepted = await runLoop({
  task: '写一个排序函数',
  generate: async ({ feedback, round }) => { calls += 1; return round === 1 ? 'v1' : `v2(${feedback.slice(0, 6)})` },
  review: async ({ round }) => (round === 1 ? { decision: 'fail', text: '缺少边界处理' } : { decision: 'pass' }),
  maxRounds: 3,
})
check('未通过会带着意见重跑', accepted.status === 'accepted' && calls === 2 && accepted.rounds[1].output.startsWith('v2'))
check('轮数上限生效', (await runLoop({
  task: 't', generate: async () => 'x', review: async () => ({ decision: 'fail', text: 'no' }), maxRounds: 3,
})).status === 'exhausted')
check('审查不可用不当作驳回', (await runLoop({
  task: 't', generate: async () => 'x', review: async () => ({ decision: 'unavailable', reason: 'host 未提供 llm 服务' }), maxRounds: 2,
})).status === 'review-unavailable')

// 宿主探测：只按能力判断，不看版本
const fakeCtx = {
  settings: { section: () => ({ key: 'local-review-loop', view: () => {} }) },
  llm: { complete: async () => 'ok' },
  get(service) { return service === 'llm' ? this.llm : undefined },
}
const caps = detect(fakeCtx)
check('能力探测：settings.section', caps.settingsSection === true && caps.llm === true)
check('能力探测：缺服务不报错', detect({}).settingsSection === false && detect({}).llm === false)

// 挂载：写回执、注册 section，缺能力时不抛
process.env.USERPROFILE = process.env.USERPROFILE || os.homedir()
const dispose = apply(fakeCtx, {})
check('挂载返回 dispose', typeof dispose === 'function')
const receipt = JSON.parse(fs.readFileSync(BOOT_FILE, 'utf8'))
check('回执记录 UI 归属客户端 slot', receipt.section.mode === 'client-slot' && receipt.plugin === pluginName)
check('回执记录能力清单', receipt.capabilities.settingsSection === true)
apply({}, {})
const bare = JSON.parse(fs.readFileSync(BOOT_FILE, 'utf8'))
check('空宿主也能挂载（无 UI 降级）', bare.section.mode === 'client-slot' && bare.capabilities.llm === false)

chooseEngine({ engine: 'ollama', model: 'qwen2.5:7b', maxRounds: 2 })
const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
check('选择执行模型可持久化', saved.model === 'qwen2.5:7b' && saved.maxRounds === 2)
check('版本号存在', typeof version === 'string')

for (const file of [CONFIG_FILE]) fs.rmSync(file, { force: true })
ollama.server.close(); llamacpp.server.close()
await new Promise(resolve => setTimeout(resolve, 50))
console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
