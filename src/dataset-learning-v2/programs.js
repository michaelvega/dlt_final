/**
 * Rule programs: Python tools the rewriter writes for the student.
 *
 * A taxonomy rule may carry a `program` ({name, description, code, tests}). The
 * rewriter writes it, `developProgram` runs its tests and has a fixer agent
 * repair the code until they pass, and the student can then call it as a tool
 * while answering (see runStudent in agents.js).
 *
 * Environment agnostic, like code-grader.js: running Python needs a subprocess,
 * so the Node CLI registers a runner (py-programs.js). With no runner
 * registered (the browser build) programs are off and the loop behaves exactly
 * like plain dataset-learning-v2.
 */

let runner = null

/**
 * Register the function that executes programs.
 * @param {(request: {mode: 'test'|'call', code: string, tests?: string, args?: object}) =>
 *   Promise<{ok: boolean, output?: string, error?: string, stdout?: string}>} fn
 */
export function registerProgramRunner(fn) {
  runner = fn
}

/** True when a runner is registered and DL_PROGRAMS is not "0". */
export function programsEnabled() {
  return runner != null && globalThis.process?.env?.DL_PROGRAMS !== '0'
}

/** Run a program's tests. */
export function testProgram(program) {
  return runner({ mode: 'test', code: program.code, tests: program.tests })
}

/** Call a program's main(args). */
export function callProgram(program, args) {
  return runner({ mode: 'call', code: program.code, args: args ?? {} })
}

const NAME_RE = /^[a-z_][a-z0-9_]{0,47}$/

/**
 * Validate a model-written program. Returns null when unusable.
 * @param {unknown} value
 * @returns {{name: string, description: string, code: string, tests: string}|null}
 */
export function normalizeProgram(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const description = typeof value.description === 'string' ? value.description.trim() : ''
  const code = typeof value.code === 'string' ? value.code : ''
  const tests = typeof value.tests === 'string' ? value.tests : ''
  if (!NAME_RE.test(name) || !description) return null
  if (!/\bdef\s+main\s*\(/.test(code)) return null
  if (!/\bassert\b/.test(tests)) return null
  return { name, description, code, tests }
}

/**
 * Test a program and repair its code until the tests pass. The tests are the
 * statement of intent and are never changed; only the code is.
 * @param {object} program  A normalized program.
 * @param {(args: {program: object, error: string}) => Promise<{code: string}|null>} fix
 * @param {number} [maxAttempts]  Test runs in total (default DL_PROGRAM_ATTEMPTS or 4).
 * @returns {Promise<{program: object, passed: boolean, attempts: number, lastError: string}>}
 */
export async function developProgram(program, fix, maxAttempts) {
  const limit =
    maxAttempts ?? (Number(globalThis.process?.env?.DL_PROGRAM_ATTEMPTS) > 0 ? Number(globalThis.process.env.DL_PROGRAM_ATTEMPTS) : 4)
  let current = program
  let lastError = ''
  let attempts = 0
  while (attempts < limit) {
    attempts++
    const result = await testProgram(current)
    if (result.ok) return { program: current, passed: true, attempts, lastError: '' }
    lastError = [result.error, result.stdout ? `stdout:\n${result.stdout}` : ''].filter(Boolean).join('\n')
    if (attempts === limit) break
    const fixed = await fix({ program: current, error: lastError })
    if (!fixed || typeof fixed.code !== 'string' || !/\bdef\s+main\s*\(/.test(fixed.code)) break
    current = { ...current, code: fixed.code }
  }
  return { program: current, passed: false, attempts, lastError }
}
