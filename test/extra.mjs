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
let loaderSpec = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaderSpec = spec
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
// The host matches what it loaded against what the module registers by id, so a
// rename that misses this string loads the module and registers nothing.
check('client 加载 id 与包名一致',
  loaderSpec?.id === JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name,
  `${loaderSpec?.id}`)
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
// 渲染桩只跑一次同步 pass，拿不到异步加载后的引擎行，所以这里校验接线本身：
// 每个引擎行都必须把各自的 kind 交给同一条 clean 路径。
const clientSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
check('引擎行按自身 kind 清理', /onClick: \(\) => clean\(engine\.kind\)/u.test(clientSource))
check('全部清理仍然保留', /clean: '清理全部缓存'/u.test(clientSource))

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

// 驻留时长：只收 Ollama 的时长写法，其余写空以回到默认。
chooseEngine({ keepAlive: '5m' })
check('合法的 keepAlive 被保存', JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).keepAlive === '5m')
chooseEngine({ keepAlive: '5 minutes' })
check('非法 keepAlive 清空而不是存死值', JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).keepAlive === '')
chooseEngine({ keepAlive: '30s' })
check('秒级写法也接受', JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).keepAlive === '30s')
check('设置页有驻留时长输入框', /keepAlive/u.test(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'))
  && /setKeepAlive\(/u.test(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')))

const judge = text => ({ get: name => (name === 'llm' ? { complete: async () => text } : undefined) })
check('PASS 判为通过', (await review(judge('PASS'), { task: 't', output: 'o' })).decision === 'pass')
const failedVerdict = await review(judge('FAIL\n缺少边界处理'), { task: 't', output: 'o' })
check('FAIL 判为驳回并带理由', failedVerdict.decision === 'fail' && failedVerdict.text.includes('缺少边界处理'))
check('乱答不算通过也不空转', (await review(judge('我觉得还可以'), { task: 't', output: 'o' })).decision === 'unavailable')
check('调不到 llm 报不可用', (await review({ get: () => undefined }, { task: 't', output: 'o' })).decision === 'unavailable')

/* ------------------------------------------------ 队列与驻留（移植自 ComfyUI） */

// generateText 带不带 keep_alive，是“驻留时长可配”能不能生效的关键。
{
  const captured = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    captured.push({ url: String(url), body: init.body === undefined ? null : JSON.parse(init.body) })
    // Two wires, two response shapes — the stub has to answer both.
    const body = String(url).includes('/v1/chat/completions')
      ? { choices: [{ message: { content: 'ok' } }] }
      : { message: { content: 'ok' } }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    }
  }
  await generateText({ kind: 'ollama', baseUrl: 'http://127.0.0.1:9', models: [] }, { model: 'm', prompt: 'p', keepAlive: '5m' })
  await generateText({ kind: 'ollama', baseUrl: 'http://127.0.0.1:9', models: [] }, { model: 'm', prompt: 'p', keepAlive: 'soon' })
  await generateText({ kind: 'llamacpp', baseUrl: 'http://127.0.0.1:9', models: [] }, { model: 'm', prompt: 'p', keepAlive: '5m' })
  globalThis.fetch = realFetch
  check('生成时携带 keep_alive', captured[0]?.body?.keep_alive === '5m', JSON.stringify(captured[0]?.body))
  check('非法 keepAlive 不下发', captured[1]?.body?.keep_alive === undefined, JSON.stringify(captured[1]?.body))
  check('llama.cpp 不带 keep_alive', captured[2]?.body?.keep_alive === undefined, JSON.stringify(captured[2]?.body))
}

// 同一个引擎的两个任务必须排队：并发不会更快，只会抢同一份显存。
{
  let concurrent = 0
  let peak = 0
  let generated = 0
  const slow = http.createServer((req, res) => {
    // Only the generation call is measured: runTask may also probe health on the
    // same engine, and a probe racing a probe is not the contention we care about.
    const isGenerate = req.url.startsWith('/api/chat')
    if (isGenerate) {
      generated += 1
      concurrent += 1
      peak = Math.max(peak, concurrent)
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      setTimeout(() => {
        if (isGenerate) concurrent -= 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: { content: 'ok' }, models: [{ name: 'm1', size: 1, size_vram: 1, expires_at: '' }] }))
      }, 60)
    })
  })
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve))
  const slowEngine = { kind: 'ollama', baseUrl: `http://127.0.0.1:${slow.address().port}`, models: [{ id: 'm1' }] }
  const pass = { get: name => (name === 'llm' ? { complete: async () => 'PASS' } : undefined) }

  const [a, b] = await Promise.all([
    runTask(pass, { task: 'job-a', model: 'm1', maxRounds: 1, engines: [slowEngine] }),
    runTask(pass, { task: 'job-b', model: 'm1', maxRounds: 1, engines: [slowEngine] }),
  ])
  slow.close()
  check('两个任务都完成', a.status === 'accepted' && b.status === 'accepted', JSON.stringify([a.status, b.status]))
  check('两次生成都真的发出去了', generated === 2, String(generated))
  check('同一引擎一次只跑一个', peak === 1, `峰值并发 ${peak}`)
}

// 接线：status 上报队列与驻留，设置页把它们显示出来。
{
  const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const clientText = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  check('生成经过串行车道', /lanes\.submit\(/u.test(indexSource))
  check('status 返回队列与驻留', /queue: lanes\.snapshot\(\)/u.test(indexSource) && /resident\b/u.test(indexSource))
  check('设置页显示驻留与排队', /residentRows/u.test(clientText) && /queueRows/u.test(clientText))
}

/* ------------------------------------- 排队上限与会话模型回退 */

{
  const { requestQueue } = await import('../index.js')
  const laneKey = 'ollama@http://127.0.0.1:1'
  let release
  const hold = new Promise(resolve => { release = resolve })
  const blocker = requestQueue.submit(laneKey, async () => { await hold })

  writeConfig({ enabled: true, model: 'm1', queueWaitSeconds: 1, maxRounds: 1 })
  const busyEngine = { kind: 'ollama', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'm1' }] }
  const judge = { get: name => (name === 'llm' ? { complete: async () => '会话模型写的' } : undefined) }

  const started = Date.now()
  const routed = await runTask(judge, { task: '写点东西', model: 'm1', maxRounds: 1, engines: [busyEngine] })
  const elapsed = Date.now() - started

  check('排队超时后改走会话模型', routed.status === 'session-fallback', JSON.stringify(routed))
  check('回退结果标路由为 session', routed.route === 'session')
  check('回退结果带会话模型的输出', routed.output === '会话模型写的', routed.output)
  check('回退结果不冒充本地轮次', Array.isArray(routed.rounds) && routed.rounds.length === 0)
  check('排队上限真的生效', elapsed < 5000, `${elapsed}ms`)

  const offline = { get: () => undefined }
  const stuck = await runTask(offline, { task: '写点东西', model: 'm1', maxRounds: 1, engines: [busyEngine] })
  check('会话模型也不可用时报 busy', stuck.status === 'busy' && /会话模型不可用/u.test(stuck.reason), JSON.stringify(stuck))

  release()
  await blocker.catch(() => {})
}

ollama.server.close(); llama.server.close()
fs.rmSync(CONFIG_FILE, { force: true })
fs.rmSync(BOOT_FILE, { force: true })
await new Promise(resolve => setTimeout(resolve, 50))
console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exitCode = failed === 0 ? 0 : 1
