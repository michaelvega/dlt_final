/**
 * Rule programs: runner + sandbox, test/fix loop, edit parsing, and the
 * student's tool loop (LLM faked by stubbing fetch). Offline; the python tests
 * skip when .venv is missing.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.OPENROUTER_API_KEY ||= 'test-key'
process.env.LLM_BASE_URL = 'http://fake.invalid/v1'

const { runProgram } = await import('./py-programs.js')
const { developProgram, normalizeProgram } = await import('./programs.js')
const { parseEdits, runStudent } = await import('./agents.js')
const { buildTaxonomyText } = await import('./prompts.js')

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const hasPython = existsSync(path.join(REPO, '.venv', 'bin', 'python'))
const py = { skip: hasPython ? false : 'no .venv' }

const ADD = {
  name: 'add',
  description: 'args {a: number, b: number}; returns a + b',
  code: 'def main(args):\n    return args["a"] + args["b"]\n',
  tests: 'assert main({"a": 2, "b": 3}) == 5\nassert main({"a": -1, "b": 1}) == 0\n',
}

test('runner: passing tests, failing tests, and a call', py, async () => {
  assert.deepEqual(await runProgram({ mode: 'test', code: ADD.code, tests: ADD.tests }), { ok: true })

  const bad = await runProgram({ mode: 'test', code: ADD.code.replace('+', '-'), tests: ADD.tests })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /AssertionError/)
  assert.match(bad.error, /tests\.py/)

  const call = await runProgram({ mode: 'call', code: ADD.code, args: { a: 40, b: 2 } })
  assert.deepEqual(call, { ok: true, output: '42' })
})

test('runner: rdkit is available to programs', py, async () => {
  const code = 'from rdkit import Chem\ndef main(args):\n    return Chem.AddHs(Chem.MolFromSmiles(args["smiles"])).GetNumAtoms()\n'
  const res = await runProgram({ mode: 'call', code, args: { smiles: 'NCCc1ccccc1' } })
  assert.deepEqual(res, { ok: true, output: '20' })
})

test('runner: sandbox blocks writes outside the temp dir and the network', { skip: !hasPython || process.platform !== 'darwin' }, async () => {
  const target = path.join(homedir(), `dl-sandbox-probe-${process.pid}.txt`)
  const code = `def main(args):\n    open(${JSON.stringify(target)}, "w").write("x")\n    return "wrote"\n`
  const res = await runProgram({ mode: 'call', code, args: {} })
  assert.equal(res.ok, false)
  assert.match(res.error, /PermissionError|Operation not permitted/)
  assert.equal(existsSync(target), false)

  const net = 'import urllib.request\ndef main(args):\n    urllib.request.urlopen("https://example.com", timeout=5)\n    return "online"\n'
  assert.equal((await runProgram({ mode: 'call', code: net, args: {} })).ok, false)
})

test('runner: a program that never finishes times out', py, async () => {
  process.env.DL_PROGRAM_TIMEOUT_MS = '3000'
  try {
    const res = await runProgram({ mode: 'call', code: 'def main(args):\n    while True: pass\n', args: {} })
    assert.equal(res.ok, false)
    assert.match(res.error, /timed out/)
  } finally {
    delete process.env.DL_PROGRAM_TIMEOUT_MS
  }
})

test('developProgram: repairs the code until the fixed tests pass', py, async () => {
  const broken = { ...ADD, code: ADD.code.replace('+', '*') }
  const seen = []
  const result = await developProgram(broken, async ({ program, error }) => {
    seen.push(error)
    assert.equal(program.tests, ADD.tests) // the fixer never sees altered tests
    return { code: ADD.code }
  }, 4)
  assert.equal(result.passed, true)
  assert.equal(result.attempts, 2)
  assert.equal(result.program.code, ADD.code)
  assert.match(seen[0], /AssertionError/)
})

test('developProgram: gives up after the attempt limit', py, async () => {
  const broken = { ...ADD, code: ADD.code.replace('+', '*') }
  let fixes = 0
  const result = await developProgram(broken, async () => {
    fixes++
    return { code: broken.code }
  }, 3)
  assert.equal(result.passed, false)
  assert.equal(result.attempts, 3)
  assert.equal(fixes, 2)
})

test('parseEdits: programs attach, invalid programs drop the edit, null removes', () => {
  const edits = parseEdits(JSON.stringify({
    edits: [
      { op: 'append', text: 'Use add for sums.', program: ADD },
      { op: 'append', text: 'Broken tool.', program: { ...ADD, tests: 'print(1)' } },
      { op: 'edit', rule_id: 3, text: 'No tool now.', program: null },
      { op: 'edit', rule_id: 4, text: 'Plain edit.' },
    ],
  }))
  assert.equal(edits.length, 3)
  assert.deepEqual(edits[0].program, normalizeProgram(ADD))
  assert.equal(edits[1].program, null)
  assert.equal('program' in edits[2], false)
})

test('taxonomy text is unchanged for rules without programs', () => {
  assert.equal(buildTaxonomyText([{ rule_id: 1, text: 'A' }, { rule_id: 2, text: 'B' }]), '1. A\n2. B')
  assert.equal(buildTaxonomyText([{ rule_id: 1, text: 'A', program: ADD }]), '1. A [tool: add]')
})

/** Stub fetch with scripted assistant replies; returns the captured requests. */
function fakeLLM(replies) {
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    const content = replies.shift() ?? '{}'
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), { status: 200 })
  }
  return requests
}

const STUDENT = { renderedBasePrompt: 'Add the numbers.', outputFormat: { answer: 'the sum' }, rowText: '40 and 2', openEnded: 1 }

test('student: no programs means one plain call, no tool text', async () => {
  const requests = fakeLLM(['{"answer":"42","cited_rules":[1]}'])
  const out = await runStudent({ ...STUDENT, taxonomyRules: [{ rule_id: 1, text: 'Add carefully.' }] })
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requests[0].messages[0].content, /tool_call/)
  assert.equal(out.predictedLabel, '42')
  assert.deepEqual(out.toolCalls, [])
})

test('student: calls a tool, gets its output, then answers', py, async () => {
  const requests = fakeLLM([
    '{"tool_call":{"name":"add","args":{"a":40,"b":2}}}',
    '{"answer":"42","cited_rules":[]}',
  ])
  const out = await runStudent({ ...STUDENT, taxonomyRules: [{ rule_id: 7, text: 'Use the add tool.', program: ADD }] })
  assert.equal(requests.length, 2)
  assert.match(requests[0].messages[0].content, /- add \(rule 7\)/)
  const toolResult = requests[1].messages.at(-1).content
  assert.match(toolResult, /<tool-result name="add">\n42\n/)
  assert.equal(out.predictedLabel, '42')
  assert.deepEqual(out.citedRuleIds, [7]) // running the tool cites its rule
})

test('student: unknown tool and exhausted budget still end in an answer', py, async () => {
  // Default budget is 6 calls: one unknown tool + five real calls use it up,
  // the seventh tool_call is refused and the next reply is graded as the answer.
  const calls = Array.from({ length: 6 }, () => '{"tool_call":{"name":"add","args":{"a":1,"b":1}}}')
  const requests = fakeLLM(['{"tool_call":{"name":"nope","args":{}}}', ...calls.slice(1), calls[0], '{"answer":"2"}'])
  const out = await runStudent({ ...STUDENT, taxonomyRules: [{ rule_id: 1, text: 'Use add.', program: ADD }] })
  assert.match(requests[1].messages.at(-1).content, /no tool named "nope"/)
  assert.match(requests[6].messages.at(-1).content, /No tool calls left/)
  assert.match(requests[7].messages.at(-1).content, /tool budget used up/)
  assert.equal(requests.length, 8)
  assert.equal(out.predictedLabel, '2')
})

test('repairs: a row that stays at 0 is not a repair', async () => {
  const { computeRepairsRegressions } = await import('./metrics.js')
  const row = (score) => ({ score, total: 100 })
  assert.deepEqual(computeRepairsRegressions([row(0), row(0)], [row(0), row(30)], true), { repairs: 1, regressions: 0 })
  assert.deepEqual(computeRepairsRegressions([row(50)], [row(60)], true), { repairs: 1, regressions: 0 })
})
