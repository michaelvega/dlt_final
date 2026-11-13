/**
 * Tests for the code-rubric grading mode (code-grader.js + perovskite-grader.js).
 *
 * Unit tests need nothing. Integration tests run the real sft_data/checker.py
 * through the Python worker and are skipped when the python environment is not
 * set up (see README: python -m venv .venv && .venv/bin/pip install numpy scipy
 * networkx pymatgen ase rdkit). No LLM calls anywhere.
 *
 * Run: npm test   (or node --test src/dataset-learning-v2/code-grader.test.js)
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseCodeRubric, resultToGrade, gradeWithCode, registerCodeGrader } from './code-grader.js'
import {
  PEROVSKITE_RUBRIC,
  PEROVSKITE_GRADER,
  extractPoscar,
  closePerovskiteWorkers,
} from './perovskite-grader.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const CRITERIA = parseCodeRubric(PEROVSKITE_RUBRIC).criteria
const sumDock = (grade) => grade.dock.reduce((s, d) => s + d.points, 0)
const near = (a, b, eps = 0.011) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`)

after(() => closePerovskiteWorkers())

// --- rubric definition ------------------------------------------------------

test('perovskite rubric: seven criteria, file is the gate, six weighted groups total 100', () => {
  assert.equal(CRITERIA.length, 7)
  assert.deepEqual(
    CRITERIA.map((c) => c.id),
    ['file', 'chemistry', 'framework', 'inorganic', 'molecular', 'sterics', 'packing']
  )
  assert.equal(CRITERIA.find((c) => c.id === 'file').gate, true)
  assert.equal(CRITERIA.filter((c) => !c.gate).reduce((s, c) => s + c.max, 0), 100)
})

test('perovskite weights match checker.py REWARD_WEIGHTS x 100', () => {
  const src = readFileSync(path.join(ROOT, 'sft_data', 'checker.py'), 'utf8')
  const m = src.match(/REWARD_WEIGHTS\s*=\s*(\{[^}]*\})/)
  assert.ok(m, 'REWARD_WEIGHTS not found in checker.py')
  const weights = JSON.parse(m[1])
  for (const c of CRITERIA.filter((x) => !x.gate)) {
    near(c.max, weights[c.id] * 100, 1e-6)
  }
})

test('parseCodeRubric accepts a JSON string and rejects malformed config', () => {
  assert.equal(parseCodeRubric(JSON.stringify(PEROVSKITE_RUBRIC)).criteria.length, 7)
  assert.throws(() => parseCodeRubric('not json'), /not valid JSON/)
  assert.throws(() => parseCodeRubric({ criteria: [] }), /grader/)
  assert.throws(() => parseCodeRubric({ grader: 'x', criteria: [{ id: 'a', gate: true }] }), /weighted/)
})

// --- score + dock mapping (pure) ---------------------------------------------

const allOnes = { file: 1, chemistry: 1, framework: 1, inorganic: 1, molecular: 1, sterics: 1, packing: 1 }

test('a perfect structure scores the full total with an empty dock', () => {
  const g = resultToGrade({ reward: 1, gate: { passed: true }, groups: allOnes }, CRITERIA)
  assert.equal(g.total, 100)
  assert.equal(g.score, 100)
  assert.deepEqual(g.dock, [])
  assert.equal(g.continuousCorrect, true)
})

test('a partly failing group docks that criterion only, with the check messages as the reason', () => {
  const groups = { ...allOnes, sterics: 0.5 }
  const reward = (30 + 25 + 15 + 10 + 5 + 10) / 100
  const g = resultToGrade(
    { reward, gate: { passed: true }, groups, reasons: { sterics: ['[soft] H...H contact 1.4 A'] } },
    CRITERIA
  )
  assert.equal(g.dock.length, 1)
  assert.match(g.dock[0].criterion, /^Sterics/)
  near(g.dock[0].points, 5)
  assert.match(g.dock[0].reason, /H\.\.\.H/)
  near(g.score, 95)
  near(sumDock(g), g.total - g.score)
})

test('a failed gate scores 0 and docks the whole total against the gate criterion', () => {
  const g = resultToGrade(
    { reward: 0, gate: { passed: false, id: 'file', reason: 'not a POSCAR' }, groups: {} },
    CRITERIA
  )
  assert.equal(g.score, 0)
  assert.equal(g.dock.length, 1)
  assert.match(g.dock[0].criterion, /^File/)
  assert.equal(g.dock[0].points, 100)
  assert.equal(g.continuousCorrect, false)
})

test('an invalid structure (reward halved) gets a penalty entry so the dock still adds up', () => {
  const g = resultToGrade(
    { reward: 0.5, gate: { passed: true }, groups: allOnes, penalty: 'structure is invalid' },
    CRITERIA
  )
  assert.equal(g.score, 50)
  assert.equal(g.dock.length, 1)
  assert.equal(g.dock[0].criterion, 'penalty')
  near(g.dock[0].points, 50)
  near(sumDock(g), g.total - g.score)
})

test('a group that could not be evaluated (null) counts 0 and says so', () => {
  const groups = { ...allOnes, packing: null }
  const g = resultToGrade({ reward: 0.9, gate: { passed: true }, groups }, CRITERIA)
  const packing = g.dock.find((d) => /^Packing/.test(d.criterion))
  assert.ok(packing)
  assert.equal(packing.points, 10)
  assert.match(packing.reason, /could not be evaluated/)
  near(sumDock(g), g.total - g.score)
})

test('dock + score always equals total across mixed results', () => {
  const cases = [
    { reward: 0.62, groups: { ...allOnes, chemistry: 0.4, framework: 0.8, molecular: 0.2 } },
    { reward: 0.3, groups: { ...allOnes, inorganic: 0, sterics: 0, packing: 0.1 } },
    { reward: 0.0, groups: { ...allOnes, chemistry: 0, framework: 0, inorganic: 0, molecular: 0, sterics: 0, packing: 0 } },
  ]
  for (const c of cases) {
    // Make reward equal the weighted mean of the groups unless the case halves it.
    const w = { chemistry: 30, framework: 25, inorganic: 15, molecular: 10, sterics: 10, packing: 10 }
    const mean = Object.entries(w).reduce((s, [k, v]) => s + v * (c.groups[k] ?? 0), 0) / 100
    const g = resultToGrade({ reward: mean, gate: { passed: true }, groups: c.groups }, CRITERIA)
    near(g.score + sumDock(g), g.total, 0.05)
  }
})

// --- engine-facing behaviour --------------------------------------------------

test('gradeWithCode fails fast, with a clear message, when no grader is registered', async () => {
  await assert.rejects(
    gradeWithCode({ rubric: { grader: 'nope', criteria: [{ id: 'a', max: 1 }] }, payload: {}, answer: '' }),
    /not registered/
  )
})

test('a grader that throws is an infrastructure error, not a score of 0', async () => {
  registerCodeGrader('boom', async () => {
    throw new Error('checker exploded')
  })
  await assert.rejects(
    gradeWithCode({ rubric: { grader: 'boom', criteria: [{ id: 'a', max: 1 }] }, payload: {}, answer: 'x' }),
    /code grader "boom" failed: checker exploded/
  )
})

test('extractPoscar strips code fences and restores escaped newlines', () => {
  assert.equal(extractPoscar('```\nA\n1.0\n```'), 'A\n1.0')
  assert.equal(extractPoscar('```vasp\nA\n1.0\n```'), 'A\n1.0')
  assert.equal(extractPoscar('A\\n1.0\\nPb'), 'A\n1.0\nPb')
  assert.equal(extractPoscar('A\n1.0'), 'A\n1.0')
  assert.equal(extractPoscar(null), '')
})

// --- integration: the real checker through the python worker ------------------

function pythonHasChecker() {
  const py = process.env.DL_PYTHON || path.join(ROOT, '.venv', 'bin', 'python')
  if (!existsSync(py)) return false
  try {
    execFileSync(py, ['-c', 'import rdkit, pymatgen, ase, scipy, networkx, numpy'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const HAVE_PY = pythonHasChecker()
const skip = HAVE_PY ? false : 'python env with rdkit/pymatgen/ase not available'

const train = readFileSync(path.join(ROOT, 'sft_data', 'train.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l))
const gold = train[0] // butylammonium, Pb, I
const goldPoscar = gold.messages[1].content
const payload = { smiles: gold.smiles, B: gold.B, X: gold.X }
const grade = (answer, p = payload) => gradeWithCode({ rubric: PEROVSKITE_RUBRIC, payload: p, answer })

test('integration: the experimental structure scores ~100 with no dock', { skip }, async () => {
  const g = await grade(goldPoscar)
  assert.equal(g.total, 100)
  assert.ok(g.score >= 99, `gold scored ${g.score}`)
  assert.deepEqual(g.dock, [])
})

test('integration: the answer may arrive fenced or JSON-escaped', { skip }, async () => {
  const fenced = await grade('```\n' + goldPoscar + '\n```')
  const escaped = await grade(goldPoscar.replace(/\n/g, '\\n'))
  assert.ok(fenced.score >= 99)
  assert.ok(escaped.score >= 99)
})

test('integration: the right structure for the wrong spacer loses chemistry points', { skip }, async () => {
  const g = await grade(goldPoscar, { ...payload, smiles: '[NH3+]CC[NH3+]' })
  assert.ok(g.score < 100)
  const chem = g.dock.find((d) => /^Chemistry/.test(d.criterion))
  assert.ok(chem, `no chemistry dock: ${JSON.stringify(g.dock)}`)
  assert.ok(chem.points > 0)
  assert.ok(chem.reason.length > 0)
  near(g.score + sumDock(g), g.total, 0.05)
})

test('integration: swapping the halide makes an invalid structure that is penalised', { skip }, async () => {
  const g = await grade(goldPoscar, { ...payload, X: 'Br' })
  assert.ok(g.score < 100)
  assert.ok(g.dock.length > 0)
  near(g.score + sumDock(g), g.total, 0.05)
})

test('integration: a truncated file and plain text fail the gate with score 0 (no throw)', { skip }, async () => {
  const truncated = goldPoscar.split('\n').slice(0, 12).join('\n')
  for (const answer of [truncated, 'I am sorry, I cannot generate that.', '']) {
    const g = await grade(answer)
    assert.equal(g.score, 0)
    assert.equal(g.dock.length, 1)
    assert.match(g.dock[0].criterion, /^File/)
    assert.equal(g.dock[0].points, 100)
  }
})

test('integration: concurrent grading across the worker pool returns each row its own result', { skip }, async () => {
  const inputs = train.slice(0, 12)
  const grades = await Promise.all(
    inputs.map((r) => grade(r.messages[1].content, { smiles: r.smiles, B: r.B, X: r.X }))
  )
  assert.equal(grades.length, 12)
  for (const g of grades) {
    assert.equal(g.total, 100)
    near(g.score + sumDock(g), g.total, 0.05)
  }
  // Mismatched pairings must score differently from matched ones.
  const swapped = await grade(inputs[0].messages[1].content, {
    smiles: inputs[1].smiles,
    B: inputs[1].B,
    X: inputs[1].X,
  })
  assert.ok(swapped.score < grades[0].score || inputs[0].smiles === inputs[1].smiles)
})
