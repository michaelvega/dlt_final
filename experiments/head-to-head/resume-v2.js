#!/usr/bin/env node
/**
 * Resume the v2 head-to-head arm after a mid-epoch failure.
 *
 * Keeps epochs 1..lastCompleted and their accepted taxonomy versions, removes
 * partial artifacts for the failed epoch, then runs only the remaining epoch.
 * The DB is never deleted.
 *
 * Usage:
 *   DL_DB_PATH=/tmp/procept-h2h-v2.db DL_CONCURRENCY=8 \
 *     node experiments/head-to-head/resume-v2.js
 *
 * Optional:
 *   TARGET_EPOCHS=5
 *   H2H_PROJECT_ID=h2h-v2
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const DB_PATH = process.env.DL_DB_PATH || '/tmp/procept-h2h-v2.db'
process.env.DL_DB_PATH = DB_PATH

const PROJECT_ID = process.env.H2H_PROJECT_ID || 'h2h-v2'
const TARGET_EPOCHS = Number(process.env.TARGET_EPOCHS) > 0 ? Number(process.env.TARGET_EPOCHS) : 5

if (!existsSync(DB_PATH)) {
  console.error(`[resume] DB not found: ${DB_PATH}`)
  process.exit(1)
}

// Remove artifacts the failed epoch wrote before it aborted. `epoch` only has
// rows for completed epochs, so MAX(epoch) is the last safe checkpoint.
let lastCompleted = 0
{
  const sql = new DatabaseSync(DB_PATH)
  lastCompleted = sql.prepare('SELECT COALESCE(MAX(epoch), 0) AS e FROM epoch').get().e ?? 0
  sql.exec('BEGIN')
  for (const table of ['row_history', 'run_log', 'taxonomy_version', 'meta_history', 'scorecard', 'epoch']) {
    sql.prepare(`DELETE FROM ${table} WHERE epoch > ?`).run(lastCompleted)
  }
  // A candidate that never reached the gate can still have inserted active
  // rules. Remove only rules created after the last completed epoch.
  sql.prepare('DELETE FROM taxonomy_rule WHERE created_epoch > ?').run(lastCompleted)
  sql.exec('COMMIT')
  sql.close()
  console.log(`[resume] kept completed epochs <= ${lastCompleted}; removed partial later-epoch artifacts`)
}

const db = await import('../../src/dataset-learning-v2/db.js')
const engine = await import('../../src/dataset-learning-v2/engine.js')

const project = db.getProject(PROJECT_ID)
if (!project) {
  console.error(`[resume] project ${PROJECT_ID} not found in ${DB_PATH}`)
  process.exit(1)
}

const epochs = db.listEpochs(PROJECT_ID).sort((a, b) => a.epoch - b.epoch)
const lastEpoch = epochs.length ? epochs[epochs.length - 1].epoch : 0
let trailingRejections = 0
for (let i = epochs.length - 1; i >= 0; i--) {
  if (epochs[i].status === 'rejected') trailingRejections++
  else break
}
const remaining = Math.max(1, TARGET_EPOCHS - lastEpoch)

console.log(
  `[resume] last completed epoch=${lastEpoch} | trailing rejections=${trailingRejections} | ` +
    `running ${remaining} epoch(s) to TARGET_EPOCHS=${TARGET_EPOCHS} | ` +
    `sample_answer=${project.sample_answer_column ?? 'null'} | concurrency=${process.env.DL_CONCURRENCY ?? 'default'}`
)

const result = await engine.runAll(PROJECT_ID, remaining, {
  showDockToRewriter: true,
  consecutiveRejections: trailingRejections,
})

console.log(`\n[resume] === ${result.epochs.length} epoch(s) ===`)
for (const s of result.epochs) {
  console.log(
    `[resume] epoch ${s.epoch}: ${s.status} metric=${Number(s.metric).toFixed(3)} ` +
      `prev=${Number(s.prevMetric).toFixed(3)} repairs=${s.repairs} regressions=${s.regressions} ` +
      `rules ${s.ruleCountBefore}->${s.ruleCountAfter} edits=${s.editsApplied}`
  )
  console.log(`[resume]   ${s.gateReason}`)
}

console.log('\n[resume] === RUN LOG ===')
for (const entry of result.log) console.log(`  [${entry.epoch}] ${entry.message}`)

// True holdout-only mean for the epoch(s) just run, using the fixed
// rubric-positive-weight denominator.
{
  const sql = new DatabaseSync(DB_PATH, { readOnly: true })
  const rows = sql
    .prepare(
      `SELECT rh.epoch,
              COUNT(*) AS n,
              AVG(CASE WHEN rh.rubric_total > 0 THEN rh.rubric_score * 1.0 / rh.rubric_total ELSE 0 END) AS mean_ratio,
              SUM(rh.continuous_correct) AS correct
         FROM row_history rh
         JOIN dataset_row dr ON dr.id = rh.row_id
        WHERE dr.split = 'holdout' AND rh.epoch > ?
        GROUP BY rh.epoch
        ORDER BY rh.epoch`
    )
    .all(lastEpoch)
  console.log('\n[resume] === TRUE HOLDOUT (20 rows) ===')
  for (const row of rows) {
    console.log(
      `[resume] epoch ${row.epoch}: mean=${Number(row.mean_ratio).toFixed(6)} fully_correct=${row.correct}/${row.n}`
    )
  }
  sql.close()
}

const accepted = db.getLatestAcceptedVersion(PROJECT_ID)
console.log('\n[resume] === FINAL ACCEPTED TAXONOMY ===')
console.log(`[resume] epoch ${accepted?.epoch ?? 0}, ${(accepted?.rules_json ?? []).length} rule(s)`)
for (const rule of accepted?.rules_json ?? []) console.log(`  ${rule.rule_id}. ${rule.text}`)
