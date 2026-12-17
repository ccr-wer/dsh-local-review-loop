/**
 * The only file that touches the host.
 *
 * Version policy (hard requirement): this plugin never imports `@deepseek-ai/*`
 * and never reads a DSH version. Everything is duck-typed at call time, so a
 * host upgrade can only change *what we find*, never break loading. When a
 * surface disappears the plugin degrades to a plain module with no UI.
 *
 * Every discovery is reported in the boot receipt so the real contract can be
 * read off a live machine instead of guessed.
 *
 * @module src/kernel.js
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STATE_DIR = path.join(os.homedir(), '.dsh', 'dsh-local-review-loop')
export const BOOT_FILE = path.join(STATE_DIR, 'boot.json')
export const CONFIG_FILE = path.join(STATE_DIR, 'config.json')

export function ensureStateDir() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
  } catch {
    /* state is a convenience, never a precondition */
  }
}

export function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function writeConfig(patch) {
  ensureStateDir()
  const next = { ...readConfig(), ...patch }
  try {
    fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    /* ignore */
  }
  return next
}

export function writeBoot(receipt) {
  ensureStateDir()
  try {
    fs.writeFileSync(BOOT_FILE, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
  } catch {
    /* ignore */
  }
}

/** What the host actually offers this round. Powers of two, no version checks. */
export function detect(ctx) {
  // cordis exposes services through both `ctx.get(name)` and (for injected
  // ones) `ctx[name]`, and which one answers varies by build. Ask both; the
  // plugin must not go blind because one accessor changed.
  const lookup = name => {
    try {
      if (typeof ctx?.get === 'function') {
        const found = ctx.get(name)
        if (found !== undefined && found !== null) return found
      }
    } catch {
      /* fall through */
    }
    try {
      return ctx?.[name] ?? null
    } catch {
      return null
    }
  }
  const callable = (owner, name) => {
    try {
      return typeof owner?.[name] === 'function'
    } catch {
      return false
    }
  }

  const settings = lookup('settings')
  const llm = lookup('llm')
  const agents = lookup('agents')
  const commands = lookup('commands')

  return {
    settings: settings !== null,
    settingsSection: callable(settings, 'section'),
    llm: llm !== null,
    llmMethods: llm === null ? [] : Object.keys(llm).filter(key => typeof llm[key] === 'function').slice(0, 30),
    agents: agents !== null,
    agentMethods: agents === null ? [] : Object.keys(agents).filter(key => typeof agents[key] === 'function').slice(0, 30),
    commands: commands !== null,
    commandMethods: commands === null ? [] : Object.keys(commands).filter(key => typeof commands[key] === 'function').slice(0, 30),
    hasGet: callable(ctx, 'get'),
    hasInject: callable(ctx, 'inject'),
  }
}

/** Resolve a service without assuming the accessor name. */
export function service(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const found = ctx.get(name)
      if (found) return found
    }
  } catch {
    /* fall through */
  }
  try {
    return ctx?.[name] ?? null
  } catch {
    return null
  }
}

/**
 * Ask the host's own session model to judge a result.
 *
 * The call shape is discovered, not imported: whichever of the common entry
 * points exists is used, and `undefined` means "this host build offers no
 * usable seam" — the caller must then report it rather than fake a verdict.
 */
export async function askSessionModel(ctx, { prompt, signal }) {
  const llm = service(ctx, 'llm')
  if (!llm) return { ok: false, reason: 'host 未提供 llm 服务' }

  const candidates = ['complete', 'generate', 'chat', 'run', 'invoke']
  for (const name of candidates) {
    if (typeof llm[name] !== 'function') continue
    try {
      const result = await llm[name]({ prompt, messages: [{ role: 'user', content: prompt }], signal })
      const text = extractText(result)
      if (typeof text === 'string' && text !== '') return { ok: true, text, via: name }
      return { ok: false, reason: `llm.${name} 返回了无法解析的结果`, via: name }
    } catch (error) {
      return { ok: false, reason: `llm.${name} 调用失败：${error?.message ?? error}`, via: name }
    }
  }
  return { ok: false, reason: 'host 的 llm 服务没有可用的调用入口' }
}

function extractText(result) {
  if (typeof result === 'string') return result
  if (result && typeof result === 'object') {
    for (const key of ['text', 'content', 'output', 'message']) {
      const value = result[key]
      if (typeof value === 'string') return value
      if (value && typeof value.content === 'string') return value.content
    }
  }
  return undefined
}

/**
 * The same seam used as the reviewer. One implementation, two names, so each
 * call site reads as what it is doing.
 */
export const reviewWithSessionModel = askSessionModel
