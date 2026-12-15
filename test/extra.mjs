/**
 * Second half of the offline suite: local engine invocation, the full
 * task → local → session-review → retry chain, and the client half (rendered
 * against a stub React + slot registry).
 *
 *   node test/extra.mjs
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

import { runTask, pickEngine, formatRun, apply, review, chooseEngine, version } from '../index.js'
import { generateText } from '../src/local.js'
import { BOOT_FILE, CONFIG_FILE, writeConfig } from '../src/kernel.js'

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

/* ---------------------------------------------------------------- local wire */

const seen = []
const ollama = await listen((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b', size: 1, details: {} }] }))
      return
    }
    if (req.url === '/api/chat') {
      const parsed = JSON.parse(body)
      seen.push(parsed)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: { role: 'assistant', content: `本地答案#${seen.length}` } }))
      return
    }
    res.writeHead(404); res.end()
  })
})

const llama = await listen((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'gguf' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body)
      seen.push(parsed)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'llama 答案' } }] }))
      return
    }
    res.writeHead(404); res.end()
  })
})

const ollamaEngine = { kind: 'ollama', baseUrl: `http://127.0.0.1:${ollama.port}`, models: [{ id: 'qwen2.5:7b' }] }
const llamaEngine = { kind: 'llamacpp', baseUrl: `http://127.0.0.1:${llama.port}`, models: [{ id: 'gguf' }] }

const text1 = await generateText(ollamaEngine, { model: 'qwen2.5:7b', prompt: 'hi' })
check('ollama 调用返回文本', text1 === '本地答案#1', text1)
check('ollama 请求体无 stream', seen[0].stream === false && seen[0].model === 'qwen2.5:7b')
const text2 = await generateText(llamaEngine, { model: 'gguf', prompt: 'hi' })
check('llama.cpp 调用返回文本', text2 === 'llama 答案', text2)
check('llama.cpp 走 openai 线', Array.isArray(seen[1].messages) && seen[1].stream === false)

let threw = ''
try { await generateText({ kind: 'ollama', baseUrl: `http://127.0.0.1:${ollama.port}` }, { model: '', prompt: 'x' }) }
catch (error) { threw = String(error.message) }
check('空模型名直接拒绝', /没有选择本地模型/u.test(threw), threw)

/* ------------------------------------------------------------ engine picking */

const scanned = { engines: [llamaEngine, ollamaEngine] }
check('按引擎种类优先', pickEngine(scanned, 'ollama', 'qwen2.5:7b')?.engine.kind === 'ollama')
check('按模型 id 命中', pickEngine(scanned, null, 'gguf')?.engine.kind === 'llamacpp')
check('无匹配时返回 null', pickEngine(scanned, 'ollama', 'not-there') === null)
check('无模型时降级到空串', pickEngine({ engines: [{ kind: 'llamacpp', baseUrl: 'x', models: [] }] }, null)?.model === '')

/* ------------------------------------------------------ full run: task → loop */

writeConfig({ host: '127.0.0.1', engine: 'ollama', model: 'qwen2.5:7b', maxRounds: 3, enabled: true })

const verdicts = ['FAIL\n缺少错误处理', 'PASS']
let reviewCalls = 0
const ctx = {
  get(service) {
    if (service !== 'llm') return undefined
    return {
      complete: async () => {
        const verdict = verdicts[Math.min(reviewCalls, verdicts.length - 1)]
        reviewCalls += 1
        return verdict
      },
    }
  },
}

// Point the scan at the mock ports by overriding the engine table through config
// is not possible (ports are fixed), so drive runTask through a shim: patch the
// config host only, and rely on pickEngine + a stubbed scan via env — instead we
// assert the chain directly with an injected engine table.
const original = fs.readFileSync(CONFIG_FILE, 'utf8')
check('配置已写入', JSON.parse(original).model === 'qwen2.5:7b')

const chain = await runTask(ctx, { task: '写一个求和函数', model: 'qwen2.5:7b', maxRounds: 3, engines: [ollamaEngine] })
check('任务走通：先被驳回、再通过', chain.status === 'accepted' && chain.rounds.length === 2, JSON.stringify({ status: chain.status, rounds: chain.rounds?.length }))
check('任务结果带上引擎与轮数', chain.engine === 'ollama' && chain.model === 'qwen2.5:7b')
check('空任务被拒绝', (await runTask(ctx, { task: '  ', engines: [ollamaEngine] })).status === 'no-task')
check('无引擎时明确报错', (await runTask(ctx, { task: 'x', engines: [] })).status === 'no-engine')
check('引擎无模型时报 no-model', (await runTask(ctx, { task: 'x', engines: [{ kind: 'llamacpp', baseUrl: 'http://127.0.0.1:1', models: [] }] })).status === 'no-model')

// 开关闸门：未启用时不得执行，即使引擎就位。
writeConfig({ enabled: false })
check('未启用时拒绝执行', (await runTask(ctx, { task: 'x', engines: [ollamaEngine] })).status === 'disabled')
writeConfig({ enabled: true })
check('启用后可执行', (await runTask(ctx, { task: 'x', engines: [ollamaEngine] })).status !== 'disabled')

// 执行入口已移到会话工具，设置页不再承载任务录入。

// Direct loop verification with the real generateText against the mock engine.
import { runLoop } from '../src/review.js'
const loop = await runLoop({
  task: '写一个求和函数',
  maxRounds: 3,
  generate: ({ feedback, round }) => generateText(ollamaEngine, {
    model: 'qwen2.5:7b',
    prompt: round === 1 ? 'first' : `retry with: ${feedback}`,
  }),
  review: async ({ round }) => (round === 1
    ? { decision: 'fail', text: '缺少错误处理' }
    : { decision: 'pass' }),
})
check('本地执行→验收→重跑 全链路', loop.status === 'accepted' && loop.rounds.length === 2, JSON.stringify(loop.status))
check('重跑时带上了验收意见', seen.at(-1).messages[0].content.includes('缺少错误处理'), JSON.stringify(seen.at(-1).messages))

/* --------------------------------------------------------------- client half */

const tree = []
const ReactStub = {
  createElement(type, props, children) {
    const node = { type, props: props ?? {}, children: children === undefined ? [] : (Array.isArray(children) ? children : [children]) }
    tree.push(node)
    return node
  },
  useState(initial) { return [initial, () => {}] },
  useEffect(fn) { try { fn() } catch { /* effect errors are the host's */ } },
}

let registered = null
let wrapper = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      const plugin = spec.factory(name => {
        if (name === 'react') return ReactStub
        throw new Error(`unexpected require ${name}`)
      })
      const ctxStub = {
        get: service => (service === 'connection'
          ? { rpc: { call: async () => ({ ok: true, value: { engines: [], scannedAt: 'now', config: {}, reviewerAvailable: true } }) } }
          : undefined),
        slots: {
          inject(_name, fn) { fn() },
          register(spec, component) { registered = spec; wrapper = component; return () => {} },
        },
      }
      plugin.apply(ctxStub)
      globalThis.__plugin = plugin
      globalThis.__inject = plugin.inject
    },
  },
}

await import('../client.js')
check('client 声明注入依赖', Array.isArray(globalThis.__inject) && globalThis.__inject.includes('slots') && globalThis.__inject.includes('connection'), JSON.stringify(globalThis.__inject))
check('client 注册了 settings.section', registered?.name === 'settings.section' && registered.id === 'local-review-loop', JSON.stringify(registered))
check('client 分区有导航标签', typeof registered?.label === 'function' && registered.label() === '本地模型验收')
check('client 传上了组件', typeof wrapper === 'function')

// Render for real: stub hooks make one pass through the component body, so any
// undefined identifier, bad hook order or missing translation key shows up here.
let rendered = null
let renderError = ''
try {
  const element = wrapper({ rpc: async () => ({ engines: [], scannedAt: 'now', config: {}, reviewerAvailable: true }) })
  // React would call the function component; the stub only records it.
  rendered = typeof element?.type === 'function' ? element.type(element.props) : element
} catch (error) {
  renderError = String(error?.message ?? error)
}
check('组件渲染不抛异常', renderError === '', renderError)

const flatten = (node, out = []) => {
  if (typeof node === 'string') { out.push(node); return out }
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (node.type === 'style') return out
  if (typeof node.props?.children === 'string') out.push(node.props.children)
  const kids = node.props?.children ?? node.children
  if (Array.isArray(kids)) kids.forEach(child => flatten(child, out))
  else if (kids !== undefined) flatten(kids, out)
  return out
}
const labels = rendered ? flatten(rendered) : []
check('渲染出标题', labels.includes('本地模型验收'), JSON.stringify(labels.slice(0, 6)))
check('设置页保留配置控件', rendered ? JSON.stringify(rendered).includes('select') : false)
check('设置页有启用开关', labels.includes('作为子 Agent 启用') && JSON.stringify(rendered).includes('checkbox'), JSON.stringify(labels.slice(0, 8)))
check('无引擎时给出启动入口', labels.includes('启动 Ollama') && labels.includes('启动 llama.cpp'), JSON.stringify(labels))
check('gguf 路径框有占位提示且失焦即存', (() => {
  const inputs = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node.props ?? {})
    const kids = node.props?.children ?? node.children
    if (Array.isArray(kids)) kids.forEach(walk)
    else if (kids && typeof kids === 'object') walk(kids)
  }
  walk(rendered)
  const pathInput = inputs.find(props => props.type === 'text')
  return Boolean(pathInput && typeof pathInput.placeholder === 'string' && typeof pathInput.onBlur === 'function')
})())
check('渲染出保存/扫描/清理', ['保存', '重新扫描', '清理全部缓存'].every(text => labels.includes(text)), JSON.stringify(labels))
check('设置页不再有任务录入框', !JSON.stringify(rendered).includes('textarea'))
check('标题说明指向会话执行', labels.some(text => typeof text === 'string' && text.includes('会话')), JSON.stringify(labels.slice(0, 4)))

// Host tools: the in-session entry points the agent calls.
const tools = []
apply({
  get: () => undefined,
  inject(_deps, callback) {
    callback({
      tools: { register(def) { tools.push(def); return () => {} } },
      effect(fn) { fn(); return () => {} },
    })
  },
}, {})
check('注册了三个会话工具', tools.length === 3, JSON.stringify(tools.map(t => t.name)))
check('工具名符合契约', ['local_review_run', 'local_engines', 'local_cache_clean'].every(n => tools.some(t => t.name === n)))
check('工具可执行且带 schema', tools.every(t => typeof t.execute === 'function' && t.parameters?.type === 'object'))
check('formatRun 输出可读', formatRun({ status: 'accepted', engine: 'ollama', model: 'm', rounds: [1, 2], output: 'done' }).includes('状态：accepted'))

/* ------------------------------------------------------- 配置与判定健壮性 */

check('版本号取自 package.json', version === JSON.parse(fs.readFileSync('package.json', 'utf8')).version, version)

writeConfig({ engine: 'ollama', model: 'qwen2.5:7b' })
chooseEngine({ model: 'llama3.1:8b' })
const afterSave = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
check('保存不会丢掉引擎选择', afterSave.engine === 'ollama' && afterSave.model === 'llama3.1:8b', JSON.stringify(afterSave))

chooseEngine({ enabled: true })
check('开关不改动模型选择', JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).model === 'llama3.1:8b')

const judge = text => ({ get: name => (name === 'llm' ? { complete: async () => text } : undefined) })
check('PASS 判为通过', (await review(judge('PASS'), { task: 't', output: 'o' })).decision === 'pass')
const failedVerdict = await review(judge('FAIL\n缺少边界处理'), { task: 't', output: 'o' })
check('FAIL 判为驳回并带理由', failedVerdict.decision === 'fail' && failedVerdict.text.includes('缺少边界处理'))
check('乱答不算通过也不空转', (await review(judge('我觉得还可以'), { task: 't', output: 'o' })).decision === 'unavailable')
check('调不到 llm 报不可用', (await review({ get: () => undefined }, { task: 't', output: 'o' })).decision === 'unavailable')

ollama.server.close(); llama.server.close()
fs.rmSync(CONFIG_FILE, { force: true })
fs.rmSync(BOOT_FILE, { force: true })
await new Promise(resolve => setTimeout(resolve, 50))
console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
