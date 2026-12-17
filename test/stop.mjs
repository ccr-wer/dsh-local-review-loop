/**
 * Stopping what we started, and refusing to stop what we did not.
 *
 *   node test/stop.mjs
 */

import path from 'node:path'

import { stopEngine } from '../src/processes.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === '' ? '' : `  — ${detail}`}`)
}

const BIN = 'D:/x/python.exe'

function harness(record, options = {}) {
  const calls = { killed: [], forgot: 0 }
  const deps = {
    record: () => record,
    alive: () => options.alive ?? true,
    image: async () => options.image ?? path.basename(BIN),
    kill: async pid => {
      calls.killed.push(pid)
      if (options.killThrows) throw new Error('access denied')
    },
    forget: () => { calls.forgot += 1 },
  }
  return { deps, calls }
}

// 没有记录：不猜、不杀
{
  const { deps, calls } = harness(null)
  const result = await stopEngine('ollama', deps)
  check('无记录时不终止任何进程', result.stopped === false && calls.killed.length === 0 && result.reason.includes('记录'), JSON.stringify(result))
}

// 进程已经没了：清理记录即可
{
  const { deps, calls } = harness({ pid: 4242, bin: BIN }, { alive: false })
  const result = await stopEngine('ollama', deps)
  check('进程已退出时清理记录', result.stopped === false && calls.forgot === 1 && calls.killed.length === 0, JSON.stringify(result))
}

// pid 被系统复用：镜像名不符就停手
{
  const { deps, calls } = harness({ pid: 4242, bin: BIN }, { image: 'chrome.exe' })
  const result = await stopEngine('ollama', deps)
  check('镜像名不符时拒绝终止', result.stopped === false && calls.killed.length === 0, JSON.stringify(result))
  check('拒绝后清掉可能失效的记录', calls.forgot === 1)
}

// 正常停止
{
  const { deps, calls } = harness({ pid: 4242, bin: BIN })
  const result = await stopEngine('ollama', deps)
  check('镜像名匹配时终止并清理记录', result.stopped === true && result.pid === 4242 && calls.killed[0] === 4242 && calls.forgot === 1, JSON.stringify(result))
}

// 镜像名拿不到（权限受限）：仍按记录停止
{
  const { deps, calls } = harness({ pid: 77, bin: BIN }, { image: '' })
  const result = await stopEngine('ollama', deps)
  check('镜像名未知时按记录停止', result.stopped === true && calls.killed[0] === 77, JSON.stringify(result))
}

// 终止失败：如实报错，不谎报成功
{
  const { deps, calls } = harness({ pid: 9, bin: BIN }, { killThrows: true })
  const result = await stopEngine('ollama', deps)
  check('终止失败时如实返回原因', result.stopped === false && result.reason.includes('access denied'), JSON.stringify(result))
  check('终止失败时不清理记录', calls.forgot === 0)
}

// 大小写不敏感（Windows）
{
  const { deps, calls } = harness({ pid: 11, bin: 'D:/x/Python.EXE' }, { image: 'python.exe' })
  const result = await stopEngine('ollama', deps)
  check('镜像名比较不区分大小写', result.stopped === true && calls.killed.length === 1)
}

console.log(failed === 0 ? '\n全部通过' : `\n失败 ${failed} 项`)
process.exitCode = failed === 0 ? 0 : 1
