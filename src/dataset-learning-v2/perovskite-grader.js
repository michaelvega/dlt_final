/**
 * Node-only code grader for 2D hybrid perovskite structures.
 *
 * Wraps sft_data/checker.py (via py/checker_worker.py) as a registered code
 * grader, so a project with rubric_mode = 'code' scores each POSCAR the model
 * writes with the checker's seven groups as the rubric:
 *
 *   file        gate (pass/fail): a readable VASP 5 POSCAR; failing scores 0
 *   chemistry   30  organic molecules are the input cation, charge neutral, stereo
 *   framework   25  only input B and X, octahedral, corner sharing, 2D, trans terminal X
 *   inorganic   15  B-X lengths, bond-valence sums, octahedral angle variance
 *   molecular   10  organic bond lengths and angles against the MMFF94 cation
 *   sterics     10  no overlaps, vdW clashes, too-short H bonds
 *   packing     10  no big voids, plausible density
 *
 * Weights are the checker's own REWARD_WEIGHTS x 100, so score / total equals
 * the checker's `reward`. Importing this module registers the grader.
 *
 * Env: DL_PYTHON (python with rdkit/pymatgen/ase; default <repo>/.venv/bin/python),
 *      DL_CHECKER_WORKERS (default 4), DL_CHECKER_TIMEOUT_MS (default 120000).
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerCodeGrader } from './code-grader.js'

export const PEROVSKITE_GRADER = 'perovskite-checker'

/** The code rubric stored in the project's rubric_json. */
export const PEROVSKITE_RUBRIC = {
  grader: PEROVSKITE_GRADER,
  criteria: [
    { id: 'file', criterion: 'File: one readable VASP 5 POSCAR (gate)', gate: true },
    { id: 'chemistry', criterion: 'Chemistry: every organic molecule is the input cation, charge neutral, stereo as given', max: 30 },
    { id: 'framework', criterion: 'Framework: only the input B and X, octahedral B, corner-sharing 2D layer, trans terminal X, X/B = 4', max: 25 },
    { id: 'inorganic', criterion: 'Inorganic: B-X bond lengths, bond-valence sums, octahedral angle variance', max: 15 },
    { id: 'molecular', criterion: 'Molecular: organic bond lengths and angles match the relaxed isolated cation', max: 10 },
    { id: 'sterics', criterion: 'Sterics: no overlaps, van der Waals clashes, too-short H bonds', max: 10 },
    { id: 'packing', criterion: 'Packing: no large empty voids, density consistent with the cation size', max: 10 },
  ],
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')
const WORKER_PY = path.join(HERE, 'py', 'checker_worker.py')

function pythonPath() {
  if (process.env.DL_PYTHON) return process.env.DL_PYTHON
  const venv = path.join(REPO_ROOT, '.venv', 'bin', 'python')
  return existsSync(venv) ? venv : 'python3'
}

/**
 * Pull the POSCAR text out of the model's answer: strips a code fence and
 * restores literal "\n" sequences when a JSON string was left unparsed.
 * @param {string} text
 * @returns {string}
 */
export function extractPoscar(text) {
  let t = String(text ?? '').trim()
  const fenced = t.match(/```[a-zA-Z]*\n([\s\S]*?)```/)
  if (fenced) t = fenced[1].trim()
  if (!t.includes('\n') && t.includes('\\n')) t = t.replace(/\\n/g, '\n')
  return t
}

// ---------------------------------------------------------------------------
// Worker pool: N persistent python processes, requests queued across them.
// ---------------------------------------------------------------------------

class Worker {
  constructor(onIdle) {
    this.onIdle = onIdle
    this.pending = null // { id, resolve, reject, timer }
    this.dead = false
    this.proc = spawn(pythonPath(), [WORKER_PY], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.stderrTail = ''
    this.proc.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-2000)
    })
    createInterface({ input: this.proc.stdout }).on('line', (line) => this.onLine(line))
    this.proc.on('error', (err) => this.fail(new Error(`cannot start ${pythonPath()}: ${err.message}`)))
    this.proc.on('exit', (code) =>
      this.fail(new Error(`checker worker exited (${code}): ${this.stderrTail.trim().split('\n').slice(-3).join(' | ')}`))
    )
  }

  onLine(line) {
    if (!this.pending) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return // stray non-JSON output; ignore
    }
    const { resolve, timer } = this.pending
    clearTimeout(timer)
    this.pending = null
    resolve(msg)
    this.onIdle(this)
  }

  fail(err) {
    this.dead = true
    if (this.pending) {
      if (this.timedOut) err = Object.assign(new Error('checker timed out'), { code: 'TIMEOUT' })
      const { reject, timer } = this.pending
      clearTimeout(timer)
      this.pending = null
      reject(err)
    }
    this.onIdle(this)
  }

  run(request, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.timedOut = true
        this.proc.kill('SIGKILL') // the exit handler rejects the pending request
      }, timeoutMs)
      this.pending = { resolve, reject, timer }
      this.proc.stdin.write(JSON.stringify(request) + '\n')
    })
  }

  close() {
    this.dead = true
    this.proc.stdin.end()
    this.proc.kill()
  }
}

const idle = []
const workers = new Set()
const queue = []
let nextId = 1

function maxWorkers() {
  const n = Number(process.env.DL_CHECKER_WORKERS)
  return n > 0 ? n : 4
}

function dispatch() {
  while (queue.length > 0) {
    let worker = idle.pop()
    while (worker && worker.dead) worker = idle.pop()
    if (!worker && workers.size < maxWorkers()) {
      worker = new Worker(onIdle)
      workers.add(worker)
    }
    if (!worker) return
    const job = queue.shift()
    worker
      .run(job.request, Number(process.env.DL_CHECKER_TIMEOUT_MS) || 120_000)
      .then(job.resolve, job.reject)
  }
}

function onIdle(worker) {
  if (worker.dead) {
    workers.delete(worker)
  } else if (!idle.includes(worker)) {
    idle.push(worker)
  }
  dispatch()
}

/** Run the checker on one structure. Rejects only on infrastructure faults. */
function checkStructure(request) {
  return new Promise((resolve, reject) => {
    queue.push({ request: { ...request, id: nextId++ }, resolve, reject })
    dispatch()
  })
}

/** Stop all workers (call at the end of a script so node can exit). */
export function closePerovskiteWorkers() {
  for (const w of workers) w.close()
  workers.clear()
  idle.length = 0
}

registerCodeGrader(PEROVSKITE_GRADER, async ({ answer, payload }) => {
  const { smiles, B, X } = payload
  if (!smiles || !B || !X) {
    throw new Error('row is missing smiles / B / X columns')
  }
  let result
  try {
    result = await checkStructure({ poscar: extractPoscar(answer), smiles, B, X })
  } catch (err) {
    if (err?.code !== 'TIMEOUT') throw err
    // A structure the checker cannot finish (for example thousands of atoms) is a bad answer.
    return { reward: 0, gate: { passed: false, id: 'file', reason: 'checker timed out on this structure' }, groups: {} }
  }
  if (!result.ok) {
    // The checker itself crashed on this input. Treat it as a failed file gate
    // for this row (the structure was unreadable to it) and keep the message.
    return { reward: 0, gate: { passed: false, id: 'file', reason: `checker error: ${result.error}` }, groups: {} }
  }
  if (result.gate) result.gate.id = 'file'
  return result
})
