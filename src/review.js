/**
 * The execute → review → retry loop.
 *
 * Local model does the work; the session's own API model only judges the
 * result. Transport is injected (`generate` / `review`) so the loop stays pure
 * and testable, and so no host import is needed here.
 *
 * A verdict is an explicit decision, not a boolean: `unavailable` must never be
 * mistaken for `fail`, or a broken judge sends the local model into retries
 * against nothing.
 *
 * @module src/review.js
 */

export const DEFAULT_MAX_ROUNDS = 3

/**
 * @param {object} options
 * @param {(input: {task: string, feedback: string, round: number, signal?: AbortSignal}) => Promise<string>} options.generate
 * @param {(input: {task: string, output: string, round: number, signal?: AbortSignal}) => Promise<{decision: 'pass'|'fail'|'unavailable', text?: string, reason?: string}>} options.review
 * @param {string} options.task
 * @param {number} [options.maxRounds]
 * @param {AbortSignal} [options.signal]
 */
export async function runLoop({ generate, review, task, maxRounds = DEFAULT_MAX_ROUNDS, signal }) {
  const limit = Number.isFinite(maxRounds) && maxRounds > 0 ? Math.floor(maxRounds) : DEFAULT_MAX_ROUNDS
  const rounds = []
  let feedback = ''
  let lastOutput = ''

  for (let round = 1; round <= limit; round += 1) {
    if (signal?.aborted === true) {
      return { status: 'aborted', rounds, output: lastOutput }
    }

    let output
    try {
      output = await generate({ task, feedback, round, signal })
    } catch (error) {
      return { status: 'generate-failed', reason: `本地模型执行失败：${error?.message ?? error}`, rounds, output: lastOutput, code: error?.code }
    }
    lastOutput = String(output ?? '')

    let verdict
    try {
      verdict = await review({ task, output: lastOutput, round, signal })
    } catch (error) {
      return { status: 'review-failed', reason: `审查模型调用失败：${error?.message ?? error}`, rounds, output: lastOutput }
    }

    rounds.push({ round, output: lastOutput, verdict })

    if (verdict?.decision === 'pass') {
      return { status: 'accepted', rounds, output: lastOutput, verdict }
    }
    if (verdict?.decision !== 'fail') {
      return { status: 'review-unavailable', reason: verdict?.reason ?? '审查模型不可用', rounds, output: lastOutput }
    }
    feedback = verdict?.text ?? verdict?.reason ?? '未通过审查，但审查模型没有给出理由'
  }

  return { status: 'exhausted', reason: `达到最大轮数 ${limit}`, rounds, output: lastOutput }
}
