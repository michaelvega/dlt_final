#!/usr/bin/env node
/**
 * Resume the dock-only ResearchRubrics run from an existing DB.
 *
 * Unlike run.js, this does NOT delete the DB. It:
 *   - keeps completed epochs and their taxonomy versions
 *   - carries the trailing rejection streak into runAll so the 3-strike
 *     restart can trigger
 *   - removes incomplete artifacts for the next epoch before re-running it
 *
 * Usage:
 *   DL_DB_PATH=/tmp/procept-dock-only-resume.db node experiments/dock-only/resume.js
 *
 * Optional:
 *   TARGET_EPOCHS=5   final epoch number (default 5)
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const DB_PATH = process.env.DL_DB_PATH || '/tmp/procept-dock-only-resume.db'
process.env.DL_DB_PATH = DB_PATH

const PROJECT_ID = 'dock-only'
const TARGET_EPOCHS = Number(process.env.TARGET_EPOCHS) > 0 ? Number(process.env.TARGET_EPOCHS) : 5

if (!existsSync(DB_PATH)) {
  console.error(`[resume] DB not found: ${DB_PATH}`)
  process.exit(1)
}

// Remove incomplete artifacts beyond the last completed epoch. This is what a
// crashed epoch leaves behind (train row histories, a candidate version, etc.).
{
  const sql = new DatabaseSync(DB_PATH)
  const last = sql.prepare('SELECT MAX(epoch) AS e FROM epoch').get()?.e ?? 0
  sql.exec('BEGIN')
  for (const table of ['row_history', 'run_log', 'taxonomy_version', 'meta_history', 'scorecard', 'epoch']) {
    sql.prepare(`DELETE FROM ${table} WHERE epoch > ?`).run(last)
  }
  sql.exec('COMMIT')
  sql.close()
  console.log(`[resume] kept completed epochs <= ${last}; removed partial later-epoch artifacts`)
}

const db = await import('../../src/dataset-learning-v2/db.js')
const engine = await import('../../src/dataset-learning-v2/engine.js')

const project = db.getProject(PROJECT_ID)
if (!project) {
  console.error(`[resume] project ${PROJECT_ID} not found in ${DB_PATH}`)
  process.exit(1)
}

const epochs = db.listEpochs(PROJECT_ID).sort((a, b) => a.epoch - b.epoch)
const lastCompleted = epochs.length ? epochs[epochs.length - 1].epoch : 0
let trailingRejections = 0
for (let i = epochs.length - 1; i >= 0; i--) {
  if (epochs[i].status === 'rejected') trailingRejections++
  else break
}
const remaining = Math.max(1, TARGET_EPOCHS - lastCompleted)

console.log(
  `[resume] last completed epoch=${lastCompleted} | trailing rejections=${trailingRejections} | ` +
    `running ${remaining} epoch(s) to TARGET_EPOCHS=${TARGET_EPOCHS} | sample_answer=${project.sample_answer_column ?? 'null'}`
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

const accepted = db.getLatestAcceptedVersion(PROJECT_ID)
console.log('\n[resume] === FINAL ACCEPTED TAXONOMY ===')
console.log(`[resume] epoch ${accepted?.epoch ?? 0}, ${(accepted?.rules_json ?? []).length} rule(s)`)
for (const rule of accepted?.rules_json ?? []) console.log(`  ${rule.rule_id}. ${rule.text}`)
