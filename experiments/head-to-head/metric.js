/**
 * Shared metric helpers for the head-to-head.
 *
 * Both arms are scored against the same denominator: the sum of the rubric's
 * POSITIVE weights. The grader-reported `total` is never trusted for the
 * reported mean — it is only a fallback when a row's rubric has no usable
 * weights at all.
 */

/**
 * Sum positive weights (or `max` values) from a rubric array / JSON string.
 * @param {Array|string|undefined|null} rubrics
 * @returns {number}
 */
export function rubricPositiveTotal(rubrics) {
  let list = rubrics
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch {
      return 0
    }
  }
  if (!Array.isArray(list)) return 0

  let total = 0
  for (const item of list) {
    const weight = Number(item?.weight ?? item?.max) || 0
    if (weight > 0) total += weight
  }
  return total
}

/**
 * Clamp a raw point score to [0, total] and divide by the true denominator.
 * @param {number} score
 * @param {number} total
 * @returns {number} 0 when total <= 0
 */
export function ratioFromPoints(score, total) {
  const denominator = Number(total)
  if (!(denominator > 0)) return 0
  const raw = Number(score)
  const clamped = Math.min(Math.max(Number.isFinite(raw) ? raw : 0, 0), denominator)
  return clamped / denominator
}

/**
 * @param {number[]} values
 * @returns {number}
 */
export function mean(values) {
  const list = Array.isArray(values) ? values : []
  if (list.length === 0) return 0
  return list.reduce((sum, value) => sum + value, 0) / list.length
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
export function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * Round only for presentation; the JSON keeps full precision (via round6).
 * @param {number} value
 * @param {number} [digits]
 * @returns {number}
 */
export function round(value, digits = 6) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  const factor = 10 ** digits
  return Math.round(n * factor) / factor
}
