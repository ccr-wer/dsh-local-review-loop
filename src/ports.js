/**
 * Listening-port discovery.
 *
 * The engines we care about (Ollama, llama.cpp) pick their port from config or
 * command line, so a fixed port list always loses somebody. We ask the OS which
 * TCP ports are actually listening, then let scan.js probe those over HTTP with
 * a strict response-shape check — an unknown listening port that answers JSON
 * in the wrong shape is simply not an engine.
 *
 * Everything here is pure Node: no DSH imports, no dependencies. The parsers
 * take text so they stay testable without spawning anything.
 *
 * @module src/ports
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'

/** Ports below this belong to the OS and are never inference servers. */
export const MIN_PORT = 1024
export const MAX_PORT = 65535
/** Upper bound on ports handed to a probe round, so a scan stays fast. */
export const PROBE_LIMIT = 64
/**
 * Windows (and the IANA default elsewhere) hands out ephemeral sockets from here
 * up. Those show up as LISTENING for RPC and other system services, never for an
 * engine, so enumerated ports at or above this line are dropped before probing.
 * Explicitly configured ports are not subject to this cut.
 */
export const EPHEMERAL_MIN = 49152

/**
 * Windows `netstat -ano -p tcp` output.
 *
 *   TCP    0.0.0.0:11434       0.0.0.0:0        LISTENING       12345
 *   TCP    [::1]:8080          [::]:0          LISTENING       6789
 *
 * @param {string} text
 * @returns {number[]} ports in file order, duplicates kept
 */
export function parseNetstat(text) {
  const ports = []
  for (const line of String(text).split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue
    const columns = line.trim().split(/\s+/)
    const local = columns[1] ?? ''
    const match = /:(\d{1,5})$/.exec(local)
    if (match) ports.push(Number(match[1]))
  }
  return ports
}

/**
 * Linux `/proc/net/tcp` (and `tcp6`) — local address is hex `IP:PORT`, state
 * `0A` means TCP_LISTEN.
 *
 *   sl  local_address rem_address   st ...
 *    0: 0100007F:2CAE 00000000:0000 0A ...
 *
 * @param {string} text
 * @returns {number[]}
 */
export function parseProcNetTcp(text) {
  const ports = []
  const lines = String(text).split(/\r?\n/)
  for (const line of lines.slice(1)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length < 4) continue
    if (columns[3] !== '0A') continue
    const match = /:([0-9A-Fa-f]{1,4})$/.exec(columns[1] ?? '')
    if (match) ports.push(Number.parseInt(match[1], 16))
  }
  return ports
}

/**
 * macOS `lsof -nP -iTCP -sTCP:LISTEN -F n` output: one `n<address>` line per
 * socket, e.g. `n127.0.0.1:11434`, `n*:8080`, `n[::1]:8000`.
 *
 * @param {string} text
 * @returns {number[]}
 */
export function parseLsof(text) {
  const ports = []
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('n')) continue
    const match = /:(\d{1,5})$/.exec(line.trim())
    if (match) ports.push(Number(match[1]))
  }
  return ports
}

/**
 * Flatten several port lists into one probe order: keep caller order (known
 * ports first), drop non-ports and system ports, drop duplicates, cap the run.
 *
 * @param {Array<number[]|undefined>} lists
 * @param {number} [limit]
 * @returns {number[]}
 */
export function collectPorts(lists, limit = PROBE_LIMIT) {
  const seen = new Set()
  const ports = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const value of list) {
      const port = Number(value)
      if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) continue
      if (seen.has(port)) continue
      seen.add(port)
      ports.push(port)
      if (ports.length >= limit) return ports
    }
  }
  return ports
}

/**
 * Remove the ephemeral range from an enumerated port list.
 *
 * @param {number[]} ports
 * @returns {number[]}
 */
export function dropEphemeral(ports) {
  return ports.filter(port => port < EPHEMERAL_MIN)
}

/**
 * Run a command with fixed arguments — never through a shell.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 2000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(String(stdout))
    })
  })
}

/**
 * Ask the OS for the TCP ports somebody is listening on.
 *
 * Never throws: a missing tool or unusual platform yields `[]`, and the caller
 * falls back to its fixed port list.
 *
 * @param {{platform?: string, run?: Function, read?: Function}} [options]
 * @returns {Promise<number[]>}
 */
export async function listListeningPorts(options = {}) {
  const platform = options.platform ?? process.platform
  const exec = options.run ?? run
  const read = options.read ?? (path => readFile(path, 'utf8'))

  try {
    if (platform === 'win32') {
      return dropEphemeral(collectPorts([parseNetstat(await exec('netstat', ['-ano', '-p', 'tcp']))]))
    }
    if (platform === 'linux') {
      const [tcp, tcp6] = await Promise.all([
        read('/proc/net/tcp').catch(() => ''),
        read('/proc/net/tcp6').catch(() => ''),
      ])
      return dropEphemeral(collectPorts([parseProcNetTcp(tcp), parseProcNetTcp(tcp6)]))
    }
    // darwin and the BSDs
    return dropEphemeral(collectPorts([parseLsof(await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'n']))]))
  } catch {
    return []
  }
}
