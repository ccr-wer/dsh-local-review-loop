/**
 * One serial lane per engine.
 *
 * Borrowed in shape from ComfyUI's `PromptQueue`: exactly one task runs at a
 * time, the rest wait in order. The reason is the same one ComfyUI has — a
 * second concurrent job does not go faster, it makes the first one slower and
 * risks an out-of-memory reload, because both jobs want the whole VRAM budget
 * for the same weights.
 *
 * Deliberately not a scheduler with priorities: our jobs are user-visible chat
 * turns of equal weight, and FIFO is what a person expects from a queue.
 *
 * @module src/queue.js
 */

/**
 * @typedef {object} LaneState
 * @property {{label: string, startedAt: number}|null} active
 * @property {number} waiting
 * @property {number} served
 */

export function createQueue() {
  /** @type {Map<string, {active: object|null, waiting: object[], served: number}>} */
  const lanes = new Map()

  const laneOf = key => {
    const existing = lanes.get(key)
    if (existing !== undefined) return existing
    const created = { active: null, waiting: [], served: 0 }
    lanes.set(key, created)
    return created
  }

  const pump = key => {
    const lane = lanes.get(key)
    if (lane === undefined || lane.active !== null || lane.waiting.length === 0) return
    const job = lane.waiting.shift()
    clearTimeout(job.waitTimer)
    lane.active = job
    job.startedAt = Date.now()
    // Not awaited: the job settles its own promise; the lane advances in `finally`.
    void job.run()
  }

  /**
   * Enqueue one task on an engine lane.
   *
   * @param {string} key lane identity, normally `kind@baseUrl`
   * @param {(signal: AbortSignal) => Promise<any>} task
   * @param {{signal?: AbortSignal, label?: string, waitTimeoutMs?: number}} [options]
   *        `waitTimeoutMs` bounds only the queue wait, never the task itself.
   * @returns {Promise<any>}
   */
  function submit(key, task, options = {}) {
    const lane = laneOf(key)
    const controller = new AbortController()

    let resolve
    let reject
    const result = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })

    // An outer abort cancels this job whether it is running or still queued.
    const outer = options.signal
    const forward = () => controller.abort(outer?.reason ?? new Error('已中断'))
    if (outer?.aborted === true) forward()
    else outer?.addEventListener?.('abort', forward, { once: true })

    const job = {
      controller,
      startedAt: 0,
      label: options.label ?? '',
      waitTimer: null,
      run: async () => {
        try {
          if (controller.signal.aborted === true) throw controller.signal.reason ?? new Error('已中断')
          resolve(await task(controller.signal))
        } catch (error) {
          reject(error)
        } finally {
          clearTimeout(job.waitTimer)
          outer?.removeEventListener?.('abort', forward)
          lane.active = null
          lane.served += 1
          pump(key)
          // Drop an idle lane so a long-lived host does not accumulate keys.
          if (lane.active === null && lane.waiting.length === 0) lanes.delete(key)
        }
      },
    }

    // A queue wait is not a task timeout: the caller decides how long a task may
    // sit behind another one, and gets a distinct code when that runs out.
    const waitMs = Number(options.waitTimeoutMs)
    if (Number.isFinite(waitMs) && waitMs > 0) {
      job.waitTimer = setTimeout(() => {
        const index = lane.waiting.indexOf(job)
        if (index < 0) return // already started: the task owns its own timeout now
        lane.waiting.splice(index, 1)
        const error = new Error(`排队超时（${Math.round(waitMs / 1000)} 秒）`)
        error.code = 'QUEUE_TIMEOUT'
        reject(error)
        if (lane.active === null && lane.waiting.length === 0) lanes.delete(key)
      }, waitMs)
    }

    lane.waiting.push(job)
    pump(key)
    return result
  }

  /**
   * Cancel the running task on a lane. Queued tasks are left alone.
   * @returns {boolean} whether anything was interrupted
   */
  function interrupt(key, reason) {
    const lane = lanes.get(key)
    if (lane?.active == null) return false
    lane.active.controller.abort(reason ?? new Error('已中断'))
    return true
  }

  /** @returns {{running: number, waiting: number}} */
  function depth(key) {
    const lane = lanes.get(key)
    if (lane === undefined) return { running: 0, waiting: 0 }
    return { running: lane.active === null ? 0 : 1, waiting: lane.waiting.length }
  }

  /** Flat view for the settings page: one row per busy lane. */
  function snapshot() {
    const rows = []
    for (const [key, lane] of lanes) {
      if (lane.active === null && lane.waiting.length === 0) continue
      rows.push({
        key,
        running: lane.active === null ? 0 : 1,
        waiting: lane.waiting.length,
        label: lane.active?.label ?? '',
        startedAt: lane.active?.startedAt ?? 0,
        served: lane.served,
      })
    }
    return rows
  }

  function total() {
    let running = 0
    let waiting = 0
    for (const lane of lanes.values()) {
      running += lane.active === null ? 0 : 1
      waiting += lane.waiting.length
    }
    return { running, waiting }
  }

  return { submit, interrupt, depth, snapshot, total }
}
