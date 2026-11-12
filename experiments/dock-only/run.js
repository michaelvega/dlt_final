#!/usr/bin/env node
/**
 * Dock-only ResearchRubrics experiment.
 *
 * Rerun of the dataset-learning-v2 `research-sample` experiment with two
 * changes:
 *   - no sample answers (`sample_answer_column = null`)
 *   - the rewriter sees the grader's rubric dock (criterion, points, reason)
 *     for wrong rows; it does NOT see the full rubric.
 *
 * The diagnostician and the student remain blind to the rubric, dock, and
 * sample answer. The grader is the only agent that reads the full rubric.
 *
 * Run (paid LLM calls):
 *   OPENROUTER_API_KEY=... node experiments/dock-only/run.js
 *   # or put the key in the repo-root .env; the shared llm.js loads it
 *
 * Optional:
 *   DL_DB_PATH=/path/to.db   (default /tmp/procept-dock-only.db)
 *
 * The CSV is the 101-row Scale AI ResearchRubrics file, byte-identical to
 * researchrubricstestdata/processed_data.csv, with columns:
 *   prompt, rubrics, domain, sample_id
 */

import { rmSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CSV_PATH = resolve(HERE, 'data/research-rubrics.csv')
const DB_PATH = process.env.DL_DB_PATH || '/tmp/procept-dock-only.db'
process.env.DL_DB_PATH = DB_PATH

const PROJECT_ID = 'dock-only'
const NUM_EPOCHS = 5

// Same system prompt / output format as run-research-sample.js.
const SYSTEM_PROMPT =
  'Domain: {{domain}}. {{taxonomy}}, solve this problem with the taxonomy of relevant rules: {{prompt}}.'

const OUTPUT_FORMAT = {
  answer: 'a complete, detailed answer addressing every part of the prompt',
  cited_rules: 'list of taxonomy rule numbers you used (e.g. [1,2])',
  explanation: 'a brief explanation of the answer (for a human reader)',
}

rmSync(DB_PATH, { force: true })
console.log(`[dock-only] DB: ${DB_PATH}`)

try {
  const db = await import('../../src/dataset-learning-v2/db.js')
  const engine = await import('../../src/dataset-learning-v2/engine.js')

  const csvText = readFileSync(CSV_PATH, 'utf8')
  console.log(`[dock-only] CSV: ${CSV_PATH} (${csvText.length} chars)`)

  const project = await engine.createProject({
    id: PROJECT_ID,
    title: PROJECT_ID,
    system_prompt: SYSTEM_PROMPT,
    output_format: OUTPUT_FORMAT,
    golden_column: null,
    rubric_mode: 'per_row',
    rubric_column: 'rubrics',
    sample_answer_column: null,
    open_ended: 1,
    holdout_pct: 0.2,
    edit_budget: 3,
    max_new_meta: 2,
    max_edits_meta: 3,
    min_citations: 5,
  })
  console.log(
    `[dock-only] project: ${project.id} | rubric=${project.rubric_column} | sample_answer=${project.sample_answer_column ?? 'null'}`
  )

  const upload = await engine.uploadCsv(PROJECT_ID, csvText)
  console.log(
    `[dock-only] uploaded: ${upload.totalRows} rows | columns=${upload.columns.join(',')} | holdout=${upload.holdoutCount} pool=${upload.poolCount}`
  )

  await engine.seedInitialTaxonomy(PROJECT_ID)

  const t0 = Date.now()
  const result = await engine.runAll(PROJECT_ID, NUM_EPOCHS, { showDockToRewriter: true })
  const secs = ((Date.now() - t0) / 1000).toFixed(1)

  console.log(`\n[dock-only] === ${result.epochs.length} epoch(s) in ${secs}s ===`)
  for (const s of result.epochs) {
    console.log(
      `[dock-only] epoch ${s.epoch}: ${s.status} metric=${s.metric.toFixed(3)} prev=${s.prevMetric.toFixed(3)} ` +
        `repairs=${s.repairs} regressions=${s.regressions} rules ${s.ruleCountBefore}->${s.ruleCountAfter} ` +
        `edits=${s.editsApplied}`
    )
    console.log(`[dock-only]   ${s.gateReason}`)
  }

  const accepted = db.getLatestAcceptedVersion(PROJECT_ID)
  console.log('\n[dock-only] === FINAL ACCEPTED TAXONOMY ===')
  console.log(`[dock-only] epoch ${accepted?.epoch ?? 0}, ${(accepted?.rules_json ?? []).length} rule(s)`)
  for (const rule of accepted?.rules_json ?? []) {
    console.log(`  ${rule.rule_id}. ${rule.text}`)
  }

  process.exit(0)
} catch (err) {
  console.error('[dock-only] FATAL:', err instanceof Error ? err.stack || err.message : err)
  process.exit(1)
}
