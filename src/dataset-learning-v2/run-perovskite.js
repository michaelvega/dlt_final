/**
 * Perovskite structure generation with the CODE rubric (rubric_mode = 'code').
 *
 * The student LLM writes a VASP 5 POSCAR for an n = 1 <100> 2D hybrid perovskite
 * (spacer SMILES, B, X). sft_data/checker.py scores it; its six weighted groups
 * (+ the file gate) are the rubric, and the per-check messages are the dock the
 * rewriter learns from. Every other agent (diagnostician, rewriter, meta) runs
 * the normal dataset-learning loop, so the output is a learned rules snippet.
 *
 * Models: every agent uses LLM_MODEL (default claude-sonnet-5-5) on the
 * Anthropic OpenAI-compatible endpoint, with ANTHROPIC_API_KEY from .env.
 * Set DL_PROVIDER=openrouter to use OPENROUTER_API_KEY / your own LLM_* instead.
 * Set DL_PROVIDER=local for a self-hosted OpenAI-compatible server through an SSH
 * tunnel (default http://127.0.0.1:8000/v1, qwen3.8-27b-4bit, LOCAL_LLM_API_KEY,
 * concurrency 8, db in runs/perovskite-local/).
 *
 * Env (all optional):
 *   DL_ROWS          unique inputs to use, spread across the dataset (default 60; 0 = all)
 *   DL_EPOCHS        epochs (default 3)
 *   DL_CONCURRENCY   parallel student calls (default 6 here)
 *   DL_DB_PATH       sqlite file (default ./perovskite-rsi.db, wiped on a fresh run)
 *   DL_PYTHON        python with rdkit/pymatgen/ase (default ./.venv/bin/python)
 *   DL_CHECKER_WORKERS  python checker processes (default 4)
 *   DL_PROGRAMS=0   no rule programs (plain dreambox2 behaviour)
 *   DL_PROGRAM_ATTEMPTS  test runs per new program before it is dropped (default 4)
 *   DL_STUDENT_MAX_TOOL_CALLS  tool calls per row (default 6)
 *   DL_PROGRAM_TIMEOUT_MS  per program run (default 60000)
 *   LLM_REASONING_EFFORT low|medium|high (default low), LLM_TIMEOUT_MS (default 400000)
 * Flags: --resume   continue an existing run in DL_DB_PATH instead of starting over
 *
 * Run: npm run perovskite
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

await import('dotenv/config')

const PROVIDER = process.env.DL_PROVIDER || 'anthropic'
if (PROVIDER === 'local') {
  // A self-hosted OpenAI-compatible server (vLLM) reached through an SSH tunnel:
  //   ssh -N -L 8000:127.0.0.1:8000 <user>@<server>
  // Key in .env as LOCAL_LLM_API_KEY. No API cost, so run at full concurrency.
  if (!process.env.LOCAL_LLM_API_KEY) {
    console.error('LOCAL_LLM_API_KEY is not set. Add the server key to .env.')
    process.exit(1)
  }
  process.env.OPENROUTER_API_KEY = process.env.LOCAL_LLM_API_KEY
  process.env.LLM_BASE_URL ||= 'http://127.0.0.1:8000/v1'
  process.env.LLM_MODEL ||= 'qwen3.8-27b-4bit'
  // The server's context is 65k tokens, shared by the prompt (rules + tool
  // round trips) and the reply, so the reply cap stays well below it.
  process.env.LLM_MAX_TOKENS ||= '12000'
  process.env.LLM_TIMEOUT_MS ||= '900000'
  process.env.DL_CONCURRENCY ||= '8'
  // Qwen3 otherwise thinks until it hits max_tokens and writes no POSCAR (all
  // four smoke-test replies were empty at a 24k cap). So: a brevity instruction
  // in the system prompt, a 12k cap, and an empty reply is re-asked once with
  // thinking off so every row gets an answer.
  process.env.LLM_EMPTY_REPLY_FALLBACK ||= '{"chat_template_kwargs":{"enable_thinking":false}}'
  // The JSON agents (diagnostician, rewriter, meta, program fixer) answer with
  // thinking off: with it on, the rewriter's thinking used the whole budget and
  // the smoke epoch got 0 edits.
  process.env.LLM_JSON_EXTRA_BODY ||= '{"chat_template_kwargs":{"enable_thinking":false}}'
  process.env.DL_DB_PATH ||= path.join(process.cwd(), 'runs', 'perovskite-local', 'perovskite-rsi.db')
  try {
    const res = await fetch(`${process.env.LLM_BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${process.env.LOCAL_LLM_API_KEY}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
  } catch (err) {
    console.error(`Cannot reach ${process.env.LLM_BASE_URL} (${err.message}). Is the SSH tunnel open?`)
    console.error('  ssh -N -L 8000:127.0.0.1:8000 <user>@<server>')
    process.exit(1)
  }
} else if (PROVIDER === 'openai') {
  // api.openai.com directly. Spend is tracked from each response's usage and
  // the run stops once DL_BUDGET_USD is reached (default $100).
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY is not set. Add it to .env.')
    process.exit(1)
  }
  process.env.OPENROUTER_API_KEY = process.env.OPENAI_API_KEY
  process.env.LLM_BASE_URL ||= 'https://api.openai.com/v1'
  process.env.LLM_MODEL ||= 'gpt-6-luna'
  process.env.LLM_API_STYLE = 'openai'
  process.env.LLM_TEMPERATURE ||= 'none' // GPT-6 models accept only the default
  process.env.LLM_REASONING_EFFORT ||= 'low'
  process.env.LLM_MAX_TOKENS ||= '48000'
  process.env.LLM_TIMEOUT_MS ||= '900000'
  // gpt-6-luna list prices, USD per 1M tokens (developers.openai.com/api/docs/pricing).
  process.env.LLM_PRICE_IN_PER_M ||= '0.10'
  process.env.LLM_PRICE_CACHED_IN_PER_M ||= '0.01'
  process.env.LLM_PRICE_OUT_PER_M ||= '0.50'
  process.env.DL_BUDGET_USD ||= '100'
  process.env.DL_CONCURRENCY ||= '8'
  process.env.DL_DB_PATH ||= path.join(process.cwd(), 'runs', 'perovskite-openai', 'perovskite-rsi.db')
  process.env.DL_SPEND_FILE ||= path.join(path.dirname(process.env.DL_DB_PATH), 'spend.json')
} else if (PROVIDER === 'anthropic') {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set. Add it to .env (or set DL_PROVIDER=openrouter).')
    process.exit(1)
  }
  // llm.js speaks OpenAI-compatible chat completions; Anthropic exposes one.
  process.env.OPENROUTER_API_KEY = process.env.ANTHROPIC_API_KEY
  process.env.LLM_BASE_URL ||= 'https://api.anthropic.com/v1'
  process.env.LLM_MODEL ||= 'claude-sonnet-5-5'
  process.env.LLM_TEMPERATURE ||= 'none' // claude-sonnet-5-5 rejects `temperature`
  process.env.LLM_MAX_TOKENS ||= '16000'
  // Sonnet 5.5 thinks for ~2 minutes per structure by default and can exhaust
  // max_tokens; low effort is ~46 s. Raise to medium/high with LLM_REASONING_EFFORT.
  process.env.LLM_REASONING_EFFORT ||= 'low'
  process.env.LLM_TIMEOUT_MS ||= '400000'
}
process.env.DL_CONCURRENCY ||= '6'
process.env.DL_DB_PATH ||= path.join(process.cwd(), 'perovskite-rsi.db')
mkdirSync(path.dirname(process.env.DL_DB_PATH), { recursive: true })

const RESUME = process.argv.includes('--resume')
const NUM_ROWS = process.env.DL_ROWS === undefined ? 60 : Number(process.env.DL_ROWS)
const NUM_EPOCHS = Number(process.env.DL_EPOCHS) > 0 ? Number(process.env.DL_EPOCHS) : 3
const PROJECT_ID = 'perovskite-code'
const OUT_DIR = path.dirname(process.env.DL_DB_PATH)

const { DB_PATH, bundledData } = await import('./cli-paths.js')
const { PEROVSKITE_RUBRIC, closePerovskiteWorkers } = await import('./perovskite-grader.js')
// Registers the Python program runner: the rewriter may attach tested tools to
// rules and the student may call them. DL_PROGRAMS=0 turns this off.
await import('./py-programs.js')

const SYSTEM_PROMPT_LINES = [
  'You are an expert in the crystallography of hybrid organic-inorganic perovskites.',
  '{{taxonomy}}',
  'Generate the crystal structure of an n = 1 <100> two-dimensional hybrid perovskite with the given spacer cation, B-site metal and X-site halide. Produce one VASP 5 POSCAR (Direct coordinates, every hydrogen atom included).',
  'Spacer cation: {{smiles}} ({{formula}})',
  'B site: {{B}}',
  'X site: {{X}}',
]

// Local models (Qwen3) tend to think until they run out of tokens.
const BREVITY = [
  'Think briefly: settle the cell, the cation placement and the atom counts in a short plan, then write the structure. Do not re-derive or re-check coordinates at length.',
  'Always finish with the final JSON answer. An answer with small errors scores far better than no answer.',
].join(' ')
if (PROVIDER === 'local') SYSTEM_PROMPT_LINES.push(BREVITY)
const SYSTEM_PROMPT = SYSTEM_PROMPT_LINES.join('\n')

const OUTPUT_FORMAT = {
  poscar: 'the complete VASP 5 POSCAR as one JSON string (use \\n for line breaks); the structure only, no commentary',
  cited_rules: 'list of taxonomy rule numbers you used (e.g. [1,2])',
}

/** Evenly spread subset of the CSV rows (keeps the Pb/Br/Sn/Cu... mix). */
function subsetCsv(csvText, rows) {
  const lines = csvText.trimEnd().split('\n')
  const header = lines[0]
  const body = lines.slice(1)
  if (!(rows > 0) || rows >= body.length) return csvText
  const picked = Array.from({ length: rows }, (_, i) => body[Math.floor((i * body.length) / rows)])
  return [header, ...picked].join('\n') + '\n'
}

if (!RESUME) {
  rmSync(DB_PATH, { force: true })
  for (const ext of ['-wal', '-shm']) rmSync(DB_PATH + ext, { force: true })
} else if (!existsSync(DB_PATH)) {
  console.error(`--resume: no database at ${DB_PATH}`)
  process.exit(1)
}

const log = (...a) => console.log('[perovskite]', ...a)

try {
  const db = await import('./db.js')
  const engine = await import('./engine.js')
  const { getSpend } = await import('./llm.js')

  log(`programs=${process.env.DL_PROGRAMS === '0' ? 'off' : 'on'}`)
  log(`model=${process.env.LLM_MODEL ?? '(LLM_MODEL)'} base=${process.env.LLM_BASE_URL ?? '(default)'} rows=${NUM_ROWS || 'all'} epochs=${NUM_EPOCHS} concurrency=${process.env.DL_CONCURRENCY}`)
  log(`db=${DB_PATH}`)

  if (!RESUME) {
    const csvText = subsetCsv(readFileSync(bundledData('perovskite-sft.csv'), 'utf8'), NUM_ROWS)
    await engine.createProject({
      id: PROJECT_ID,
      title: 'Perovskite structures (code rubric)',
      system_prompt: SYSTEM_PROMPT,
      output_format: OUTPUT_FORMAT,
      golden_column: null,
      rubric_mode: 'code',
      rubric_json: JSON.stringify(PEROVSKITE_RUBRIC),
      open_ended: 1,
      holdout_pct: 0.2,
      edit_budget: 3,
      max_new_meta: 2,
      max_edits_meta: 3,
      min_citations: 5,
    })
    const up = await engine.uploadCsv(PROJECT_ID, csvText)
    log(`uploaded ${up.totalRows} rows | holdout=${up.holdoutCount} pool=${up.poolCount}`)
    await engine.seedInitialTaxonomy(PROJECT_ID)
  }

  const done = db.listEpochs(PROJECT_ID)
  const first = done.length > 0 ? done[done.length - 1].epoch + 1 : 1
  const summaries = []
  let failures = 0
  for (let epoch = first; epoch < first + NUM_EPOCHS; epoch++) {
    const t0 = Date.now()
    log(`=== epoch ${epoch} starting ===`)
    try {
      // The dock (per rubric group deductions + check messages) goes to the rewriter.
      const s = await engine.runEpoch(PROJECT_ID, epoch, { showDockToRewriter: true })
      summaries.push({ epoch, ...s })
      log(
        `epoch ${epoch} done (${((Date.now() - t0) / 1000).toFixed(0)}s): ${s.status} metric=${s.metric.toFixed(3)} ` +
          `prev=${s.prevMetric.toFixed(3)} repairs=${s.repairs} regressions=${s.regressions} ` +
          `rules ${s.ruleCountBefore}->${s.ruleCountAfter} edits=${s.editsApplied}`
      )
      log(`  ${s.gateReason}`)
      const spent = getSpend()
      if (spent.calls > 0 && process.env.LLM_PRICE_OUT_PER_M) {
        log(`  spend so far: $${spent.usd.toFixed(2)}${process.env.DL_BUDGET_USD ? ` of $${process.env.DL_BUDGET_USD}` : ''} (${spent.calls} calls)`)
      }
    } catch (err) {
      failures++
      console.error(`[perovskite] epoch ${epoch} ERROR: ${err instanceof Error ? err.message : err}`)
      if (err instanceof Error && err.stack) console.error(err.stack)
      break // an infrastructure error (grader or LLM) invalidates the epoch; stop rather than burn budget
    }
  }

  const accepted = db.getLatestAcceptedVersion(PROJECT_ID)
  log('=== FINAL ===')
  log(`accepted taxonomy: epoch ${accepted?.epoch ?? 0}, ${accepted?.rules_json?.length ?? 0} rule(s)`)
  for (const r of accepted?.rules_json ?? []) {
    console.log(`  ${r.rule_id}. ${r.text}${r.program ? ` [tool: ${r.program.name}]` : ''}`)
  }
  writeFileSync(
    path.join(OUT_DIR, 'perovskite-rsi-summary.json'),
    JSON.stringify({ model: process.env.LLM_MODEL, epochs: summaries, rules: accepted?.rules_json ?? [] }, null, 2)
  )
  closePerovskiteWorkers()
  process.exit(failures > 0 ? 1 : 0)
} catch (err) {
  console.error('[perovskite] FATAL:', err instanceof Error ? err.stack || err.message : err)
  closePerovskiteWorkers()
  process.exit(1)
}
