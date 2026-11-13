/**
 * "Rubric from code" grading mode (rubric_mode = 'code').
 *
 * Instead of an LLM grader reading a rubric, a program scores the student's
 * answer and each rubric criterion is one of the program's check groups. The
 * rest of the loop is unchanged: the score/total feed the gate, and the per
 * criterion deductions (the "dock") feed the rewriter exactly like an LLM
 * grader's dock does (see showDockToRewriter in engine.js).
 *
 * This file is environment agnostic (no node:* imports, no browser globals) so
 * the engine can import it in both builds. A concrete grader that needs a
 * subprocess (perovskite-grader.js) registers itself from the Node CLI; the
 * browser build has none, so a code project fails fast there with a clear
 * message instead of silently scoring 0.
 *
 * Project config: rubric_mode = 'code', open_ended = 1, and rubric_json =
 *   { "grader": "<registered name>", "criteria": [{ "id", "criterion", "max" }] }
 * (a JSON string or an object). Weighted criteria's `max` points sum to the
 * row's total; a criterion with `"gate": true` is pass/fail (a failed gate scores
 * the whole answer 0) and carries no points of its own.
 */

const graders = new Map()

/**
 * Register a code grader.
 * @param {string} name
 * @param {(args: {answer: string, payload: Record<string, unknown>, criteria: Array<object>}) => Promise<object>} fn
 *   Resolves to a grader result; see {@link resultToGrade}.
 */
export function registerCodeGrader(name, fn) {
  graders.set(name, fn)
}

export function getCodeGrader(name) {
  return graders.get(name) ?? null
}

/**
 * Parse a project's code rubric config.
 * @param {string|object|null|undefined} rubric
 * @returns {{grader: string, criteria: Array<{id: string, criterion: string, max: number, gate: boolean}>}}
 */
export function parseCodeRubric(rubric) {
  let value = rubric
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      throw new Error('code rubric: rubric_json is not valid JSON')
    }
  }
  if (!value || typeof value !== 'object' || typeof value.grader !== 'string' || !value.grader) {
    throw new Error('code rubric: rubric_json must be {"grader": "<name>", "criteria": [...]}')
  }
  const criteria = (Array.isArray(value.criteria) ? value.criteria : [])
    .map((c) => ({
      id: String(c?.id ?? ''),
      criterion: String(c?.criterion ?? c?.id ?? ''),
      max: c?.gate === true ? 0 : Number(c?.max),
      gate: c?.gate === true,
    }))
    .filter((c) => c.id && (c.gate || c.max > 0))
  if (!criteria.some((c) => !c.gate)) throw new Error('code rubric: criteria must list at least one weighted { id, max > 0 }')
  return { grader: value.grader, criteria }
}

const round2 = (n) => Math.round(n * 100) / 100
const clamp01 = (n) => Math.min(Math.max(Number.isFinite(n) ? n : 0, 0), 1)

/**
 * Turn a grader result into the grade shape the loop uses.
 *
 * A grader result is
 *   { reward: 0..1,                 // overall, authoritative
 *     gate: { passed: boolean, id?: string, reason?: string },   // optional pass/fail gate
 *     groups: { [id]: 0..1|null },  // per criterion score (null = could not be evaluated, counts 0)
 *     reasons: { [id]: string[] },  // why a criterion lost points (failing check messages)
 *     penalty?: string }            // why the pre-penalty score was reduced (e.g. "invalid structure")
 *
 * score = reward * total. Each criterion loses max * (1 - groupScore); a gate
 * failure docks the whole total against the gate criterion; any remaining gap
 * between the weighted group score and the authoritative reward (for example
 * a halving for an invalid structure) is docked as one "penalty" entry, so the
 * dock always explains total - score.
 *
 * @param {object} result
 * @param {Array<{id: string, criterion: string, max: number, gate?: boolean}>} criteria
 * @returns {{correct: null, continuousCorrect: boolean, score: number, total: number, dock: Array<{criterion: string, points: number, reason: string}>}}
 */
export function resultToGrade(result, criteria) {
  const total = criteria.reduce((sum, c) => sum + (c.gate ? 0 : c.max), 0)
  const reward = clamp01(Number(result?.reward))
  const score = round2(reward * total)
  const dock = []

  const gate = result?.gate
  if (gate && gate.passed === false) {
    const gateCriterion = criteria.find((c) => c.id === gate.id)
    dock.push({
      criterion: gateCriterion?.criterion ?? gate.id ?? 'gate',
      points: round2(total),
      reason: gate.reason || 'gate failed, so the whole answer scores 0',
    })
    return { correct: null, continuousCorrect: false, score: 0, total, dock }
  }

  const groups = result?.groups ?? {}
  let weighted = 0
  let weightSum = 0
  for (const c of criteria) {
    if (c.gate) continue // gate criteria are pass/fail, not weighted
    weightSum += c.max
    const raw = groups[c.id]
    const g = raw == null ? 0 : clamp01(Number(raw))
    weighted += c.max * g
    const lost = round2(c.max * (1 - g))
    if (lost >= 0.01) {
      const why = (result?.reasons?.[c.id] ?? []).filter(Boolean)
      dock.push({
        criterion: c.criterion,
        points: lost,
        reason: why.length > 0 ? why.join('; ') : raw == null ? 'could not be evaluated' : `scored ${round2(g)} of 1`,
      })
    }
  }

  // Anything between the weighted group score and the authoritative score.
  const preReward = weightSum > 0 ? weighted / weightSum : 0
  const gap = round2((preReward - reward) * total)
  if (gap >= 0.01) {
    dock.push({
      criterion: 'penalty',
      points: gap,
      reason: result?.penalty || 'overall reward was reduced below the weighted group score',
    })
  }

  return { correct: null, continuousCorrect: total > 0 && score / total >= 0.8, score, total, dock }
}

/**
 * Grade one answer with the project's registered code grader.
 * @param {{rubric: string|object, payload: Record<string, unknown>, answer: string}} args
 * @returns {Promise<ReturnType<typeof resultToGrade>>}
 */
export async function gradeWithCode({ rubric, payload, answer }) {
  const config = parseCodeRubric(rubric)
  const grader = getCodeGrader(config.grader)
  if (!grader) {
    throw new Error(
      `code rubric: grader "${config.grader}" is not registered. Code grading runs in the Node CLI ` +
        '(import perovskite-grader.js); the browser build has no code graders.'
    )
  }
  let result
  try {
    result = await grader({ answer: String(answer ?? ''), payload: payload ?? {}, criteria: config.criteria })
  } catch (err) {
    // A grader that cannot run is an infrastructure fault, not a bad answer:
    // surface it instead of teaching the taxonomy from a score of 0.
    throw new Error(`code grader "${config.grader}" failed: ${err instanceof Error ? err.message : err}`)
  }
  return resultToGrade(result, config.criteria)
}
