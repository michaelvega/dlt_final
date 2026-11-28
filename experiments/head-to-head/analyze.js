#!/usr/bin/env node
/**
 * Analyze the completed (or partial) head-to-head run.
 *
 * Reads:
 *   /tmp/procept-h2h-v2.db                         (v2 per-epoch holdout rows)
 *   <rrsi>/runs/h2h-rrsi/frontier.json             (RRSI per-round S)
 *   <rrsi>/runs/h2h-rrsi/history.jsonl             (accepted edit counts)
 *   /tmp/procept-h2h/rrsi-run-meta.json            (RRSI holdout verification)
 *   /tmp/procept-h2h/summary.json                  (optional cross-check)
 *
 * Prints the same table as summary.json and warns loudly if the two arms did
 * not evaluate the same holdout source indices / sample_id rows.
 *
 * Usage:
 *   node experiments/head-to-head/analyze.js
 */

import { existsSync, readFileSync } from 'node:fs'

import {
  EXPECTED_HOLDOUT_SOURCE_INDICES,
  RRSI_META_PATH,
  RRSI_RUN_DIR,
  SUMMARY_PATH,
  V2_DB_PATH,
  V2_PROJECT_ID,
} from './config.js'
import { readRrsiReport, readV2Report } from './v2-report.js'

const warnings = []

function warn(message) {
  warnings.push(message)
  console.log(`WARNING: ${message}`)
}

function fmt(value, digits = 6) {
  if (value === null || value === undefined || value === '') return 'n/a'
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(digits) : 'n/a'
}

function sameArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function printV2(report) {
  console.log('\n=== dataset-learning-v2 (h2h-v2) ===')
  console.log(`DB: ${V2_DB_PATH}`)
  console.log(
    'epoch  status    gate      n   trueHoldoutMean  engineMetric  repairs  regressions  rules'
  )
  for (const epoch of report.epochs) {
    console.log(
      [
        String(epoch.epoch).padStart(5),
        String(epoch.status ?? '?').padEnd(9),
        (epoch.gatePassed ? 'accepted' : 'rejected').padEnd(9),
        String(epoch.holdoutN).padStart(3),
        fmt(epoch.trueHoldoutMean).padStart(16),
        fmt(epoch.engineMetric).padStart(13),
        String(epoch.repairs ?? 'n/a').padStart(8),
        String(epoch.regressions ?? 'n/a').padStart(12),
        String(epoch.ruleCount ?? 'n/a').padStart(6),
      ].join('  ')
    )
  }

  console.log(
    `\nfinal accepted taxonomy: epoch ${report.finalAccepted.epoch ?? 'n/a'}, ` +
      `${report.finalAccepted.ruleCount} rule(s)`
  )
  for (const rule of report.finalAccepted.rules) {
    console.log(`  ${rule.rule_id}. ${rule.text}`)
  }
  console.log(
    `final accepted holdout true mean: ${fmt(report.finalAcceptedHoldoutTrueMean)} ` +
      `(epoch ${report.finalAccepted.epoch ?? 'n/a'})`
  )
  console.log(
    `best observed holdout true mean: ${fmt(report.bestObserved.trueHoldoutMean)} ` +
      `(epoch ${report.bestObserved.epoch ?? 'n/a'})`
  )
  console.log(
    `accepted epochs: ${report.acceptedEpochCount}/${report.epochs.length}`
  )

  if (report.graderTotalMismatchCount > 0) {
    warn(
      `${report.graderTotalMismatchCount} v2 holdout row(s) stored a grader-reported total ` +
        `different from the rubric's positive-weight sum. The report used the rubric sum.`
    )
  }
  if (report.missingHoldoutRows > 0) {
    warn(
      `${report.missingHoldoutRows} v2 holdout row evaluation(s) are missing from row_history ` +
        `(partial run or restart).`
    )
  }
}

function printRrsi(report) {
  console.log('\n=== RRSI (h2h-rrsi) ===')
  console.log(`run dir: ${RRSI_RUN_DIR}`)
  console.log('round  accepted  n   trueHoldoutMean        dS  acceptedEdits/evaluatedEdits')
  for (const round of report.rounds) {
    console.log(
      [
        String(round.t).padStart(5),
        (round.accepted ? 'yes' : 'no').padEnd(8),
        String(report.holdoutN).padStart(3),
        fmt(round.trueHoldoutMean).padStart(16),
        fmt(round.dS).padStart(9),
        `${round.acceptedEdits}/${round.evaluatedEdits}`.padStart(28),
      ].join('  ')
    )
  }

  console.log(`\nfinal round true mean: ${fmt(report.finalRoundMean)}`)
  console.log(
    `best round true mean: ${fmt(report.bestRound.trueHoldoutMean)} ` +
      `(round ${report.bestRound.t ?? 'n/a'})`
  )
  console.log(
    `accepted rounds: ${report.acceptedRounds}/${report.rounds.length}; ` +
      `accepted edits: ${report.acceptedEdits}/${report.evaluatedEdits}`
  )
  const harness = report.finalHarness ?? {}
  console.log('final harness:')
  console.log(`  instruction: ${JSON.stringify(harness.instruction ?? '')}`)
  console.log(`  template:    ${JSON.stringify(harness.template ?? '')}`)
}

function main() {
  console.log('=== head-to-head analysis ===')
  console.log(`expected holdout source indices: ${JSON.stringify([...EXPECTED_HOLDOUT_SOURCE_INDICES])}`)

  let v2 = null
  try {
    v2 = readV2Report({ dbPath: V2_DB_PATH, projectId: V2_PROJECT_ID })
    console.log(`v2 holdout source indices:      ${JSON.stringify(v2.holdoutSourceIndices)}`)
    if (!sameArray(v2.holdoutSourceIndices, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
      warn('v2 holdout source indices DO NOT match the expected shared holdout.')
    }
  } catch (error) {
    warn(`v2 report unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  let rrsi = null
  try {
    rrsi = readRrsiReport({ runDir: RRSI_RUN_DIR, holdoutN: EXPECTED_HOLDOUT_SOURCE_INDICES.length })
  } catch (error) {
    warn(`RRSI report unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  let meta = null
  if (existsSync(RRSI_META_PATH)) {
    meta = readJson(RRSI_META_PATH, null)
    if (meta) {
      console.log(`RRSI holdout source indices:   ${JSON.stringify(meta.holdoutSourceIndices)}`)
      if (!sameArray(meta.holdoutSourceIndices, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
        warn('RRSI holdout source indices DO NOT match the expected shared holdout.')
      }
    }
  } else {
    warn(`RRSI holdout metadata missing at ${RRSI_META_PATH}; cannot verify its indices.`)
  }

  if (v2 && meta) {
    const match = sameArray(v2.holdoutSampleIds, meta.holdoutSampleIds)
    console.log(`v2/RRSI sample_id rows match:  ${match ? 'yes' : 'NO'}`)
    if (!match) {
      warn('v2 and RRSI evaluated different sample_id rows.')
    }
  }

  if (v2) printV2(v2)
  if (rrsi) printRrsi(rrsi)

  if (v2 || rrsi) {
    const v2Final = v2?.finalAcceptedHoldoutTrueMean ?? null
    const rrsiFinal = rrsi?.finalRoundMean ?? null
    const delta =
      v2Final !== null && rrsiFinal !== null ? rrsiFinal - v2Final : null

    console.log('\n=== comparison (true positive-weight holdout mean) ===')
    console.log(`v2 final accepted: ${fmt(v2Final)}`)
    console.log(`RRSI final round:  ${fmt(rrsiFinal)}`)
    console.log(`delta (RRSI - v2): ${fmt(delta)}`)
    if (delta !== null) {
      console.log(
        `winner by final:   ${Math.abs(delta) < 1e-12 ? 'tie' : delta > 0 ? 'RRSI' : 'v2'}`
      )
    }
    console.log(
      `\nmetric basis: clamp(grader raw points, 0, positive-weight sum) / positive-weight sum`
    )
  }

  // Cross-check summary.json when it exists.
  if (existsSync(SUMMARY_PATH)) {
    const summary = readJson(SUMMARY_PATH, null)
    const missing = summary?.v2?.missingEpochsAfterRestart ?? []
    if (Array.isArray(missing) && missing.length > 0) {
      warn(
        `summary.json reports v2 epoch(s) ${missing.join(', ')} were lost to a restart reset.`
      )
    }
    const summaryMatch = summary?.holdout?.sameRows
    if (summaryMatch === false) {
      warn('summary.json reports the two arms did not evaluate the same rows.')
    }
  }

  console.log('')
  if (warnings.length === 0) {
    console.log('No holdout or metric warnings.')
  } else {
    console.log(`${warnings.length} warning(s):`)
    for (const message of warnings) console.log(`  - ${message}`)
  }
}

main()
