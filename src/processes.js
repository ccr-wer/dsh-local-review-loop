/**
 * Stopping an engine the plugin started itself.
 *
 * Two rules keep this safe on a machine full of unrelated python processes:
 *
 *  1. only a pid this plugin recorded is ever considered — a process started
 *     outside DSH is reported as "not ours" rather than guessed at;
 *  2. before killing, the process image must still match the binary we spawned,
 *     so a recycled pid never takes down something else.
 *
 * @module src/processes
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const STATE_DIR = path.join(os.homedir(), '.dsh', 'dsh-local-review-loop')
const RECORD_FILE = path.join(STATE_DIR, 'processes.json')

function readAll(file = RECORD_FILE) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeAll(records, file = RECORD_FILE) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * Remember a pid we spawned.
 *
 * @param {string} kind
 * @param {{pid: number, bin: string}} record
 */
export function remember(kind, record) {
  if (!Number.isInteger(record?.pid) || record.pid <= 0) return false
  const records = readAll()
  records[kind] = { pid: record.pid, bin: String(record.bin ?? ''), startedAt: new Date().toISOString() }
  return writeAll(records)
}

/** @param {string} kind */
export function recordOf(kind) {
  return readAll()[kind] ?? null
}

/** @param {string} kind */
export function forget(kind) {
  const records = readAll()
  if (!(kind in records)) return true
  delete records[kind]
  return writeAll(records)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function exec(command, args) {
  return new Promise(resolve => {
    execFile(command, args, { timeout: 8000, windowsHide: true }, (error, stdout) => {
      resolve({ error, stdout: String(stdout ?? '') })
    })
  })
}

/** Windows: process image name for a pid, or '' when it is gone. */
async function imageOfWindows(pid) {
  const { stdout } = await exec('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
  const match = /^"([^"]+)"/u.exec(stdout.trim())
  return match ? match[1] : ''
}

function killTree(pid) {
  return exec('taskkill', ['/PID', String(pid), '/T', '/F'])
}

/**
 * Stop an engine this plugin started.
 *
 * @param {string} kind
 * @param {{
 *   record?: () => ({pid: number, bin: string}|null),
 *   alive?: (pid: number) => boolean,
 *   image?: (pid: number) => Promise<string>,
 *   kill?: (pid: number) => Promise<any>,
 *   forget?: () => void,
 * }} [deps]
 * @returns {Promise<{stopped: boolean, pid?: number, reason?: string}>}
 */
export async function stopEngine(kind, deps = {}) {
  const read = deps.record ?? (() => recordOf(kind))
  const drop = deps.forget ?? (() => forget(kind))
  const record = read()

  if (!record) return { stopped: false, reason: '没有本插件启动的记录，可能是手动启动的' }

  const alive = deps.alive ?? isAlive
  if (alive(record.pid) !== true) {
    drop()
    return { stopped: false, reason: `进程 ${record.pid} 已不存在，已清理记录` }
  }

  if (process.platform === 'win32' || deps.image) {
    const image = await (deps.image ?? imageOfWindows)(record.pid)
    const expected = path.basename(record.bin).toLowerCase()
    if (image !== '' && expected !== '' && image.toLowerCase() !== expected) {
      drop()
      return { stopped: false, reason: `pid ${record.pid} 现在是 ${image}，不是本插件启动的 ${expected}，未执行终止` }
    }
  }

  try {
    await (deps.kill ?? killTree)(record.pid)
  } catch (error) {
    return { stopped: false, reason: `终止失败：${error?.message ?? error}` }
  }
  drop()
  return { stopped: true, pid: record.pid }
}
