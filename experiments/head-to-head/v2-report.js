/**
 * Read the v2 arm directly from its SQLite DB.
 *
 * Used by run.js (to build summary.json) and analyze.js (to reprint the table),
 * so both report exactly the same numbers. Reads are read-only and do not
 * import dataset-learning-v2's db.js, avoiding any DL_DB_PATH coupling.
 */

import { existsSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { finiteOrNull, mean, ratioFromPoints, rubricPositiveTotal } from './metric.js'

function safeJson(text, fallback) {
  if (text === null || text === undefined) return fallback
  if (typeof text === 'object') return text
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * @param {{dbPath: string, projectId: string}} args
 * @returns {{
 *   dbPath: string,
 *   projectId: string,
 *   project: object|null,
 *   holdoutSourceIndices: number[],
 *   holdoutSampleIds: string[],
 *   epochs: Array<object>,
 *   acceptedEpochCount: number,
 *   finalAccepted: {epoch: number|null, rules: Array, ruleCount: number},
 *   finalAcceptedHoldoutTrueMean: number|null,
 *   bestObserved: {epoch: number|null, trueHoldoutMean: number|null},
 *   graderTotalMismatchCount: number,
 *   missingHoldoutRows: number
 * }}
 */
export function readV2Report({ dbPath, projectId }) {
  if (!existsSync(dbPath)) {
    throw new Error(`v2 DB not found: ${dbPath}`)
  }

  const sql = new DatabaseSync(dbPath)
  try {
    const project = sql.prepare('SELECT * FROM project WHERE id = ?').get(projectId) ?? null

    const datasetRows = sql
      .prepare(
        'SELECT id, source_index, payload_json, split FROM dataset_row WHERE project_id = ? ORDER BY source_index ASC'
      )
      .all(projectId)
      .map((row) => ({
        ...row,
        source_index: Number(row.source_index),
        payload: safeJson(row.payload_json, {}),
      }))

    const holdoutRows = datasetRows.filter((row) => row.split === 'holdout')
    const holdoutSourceIndices = holdoutRows.map((row) => row.source_index)
    const holdoutSampleIds = holdoutRows.map((row) => String(row.payload?.sample_id ?? row.source_index))

    const historyRows = sql
      .prepare(
        `SELECT rowid AS rid, row_id, epoch, rubric_score, rubric_total
           FROM row_history
          WHERE project_id = ?
          ORDER BY rowid ASC`
      )
      .all(projectId)

    // epoch -> row_id -> latest history row (last rowid wins if duplicated)
    const historyByEpoch = new Map()
    for (const record of historyRows) {
      const epoch = Number(record.epoch)
      if (!historyByEpoch.has(epoch)) historyByEpoch.set(epoch, new Map())
      historyByEpoch.get(epoch).set(record.row_id, record)
    }

    const epochRows = sql
      .prepare(
        `SELECT rowid AS rid, epoch, status, gate_passed, metrics_json
           FROM epoch
          WHERE project_id = ?
          ORDER BY epoch ASC, rowid ASC`
      )
      .all(projectId)

    const candidateVersions = sql
      .prepare(
        `SELECT rowid AS rid, epoch, rules_json
           FROM taxonomy_version
          WHERE project_id = ? AND is_candidate = 1
          ORDER BY epoch ASC, rowid ASC`
      )
      .all(projectId)
    const candidateRulesByEpoch = new Map()
    for (const version of candidateVersions) {
      candidateRulesByEpoch.set(Number(version.epoch), safeJson(version.rules_json, []))
    }

    // One row per epoch (last row wins).
    const epochByNumber = new Map()
    for (const row of epochRows) epochByNumber.set(Number(row.epoch), row)

    const epochs = []
    let graderTotalMismatchCount = 0
    let missingHoldoutRows = 0

    for (const [epoch, row] of [...epochByNumber.entries()].sort((a, b) => a[0] - b[0])) {
      const metrics = safeJson(row.metrics_json, {})
      const history = historyByEpoch.get(epoch) ?? new Map()

      const ratios = []
      let missing = 0
      let mismatches = 0

      for (const holdoutRow of holdoutRows) {
        const record = history.get(holdoutRow.id)
        if (!record) {
          missing++
          continue
        }

        // The true denominator comes from the rubric itself. The stored
        // rubric_total is only used when the rubric has no positive weights.
        const trueTotal = rubricPositiveTotal(holdoutRow.payload?.rubrics)
        const storedTotal = numberOrNull(record.rubric_total)
        if (
          trueTotal > 0 &&
          storedTotal !== null &&
          Math.abs(storedTotal - trueTotal) > 1e-6
        ) {
          mismatches++
        }
        const denominator =
          trueTotal > 0 ? trueTotal : storedTotal !== null && storedTotal > 0 ? storedTotal : 0
        if (!(denominator > 0)) {
          missing++
          continue
        }

        ratios.push(ratioFromPoints(record.rubric_score, denominator))
      }

      graderTotalMismatchCount += mismatches
      missingHoldoutRows += missing

      const rules = candidateRulesByEpoch.get(epoch) ?? []
      epochs.push({
        epoch,
        status: row.status ?? null,
        gatePassed: Number(row.gate_passed) === 1,
        holdoutN: ratios.length,
        trueHoldoutMean: ratios.length > 0 ? mean(ratios) : null,
        missingHoldoutRows: missing,
        graderTotalMismatches: mismatches,
        engineMetric: numberOrNull(metrics.continuousAccuracy),
        engineTrainMetric: numberOrNull(metrics.trainMetric),
        repairs: numberOrNull(metrics.repairs),
        regressions: numberOrNull(metrics.regressions),
        ruleCount: Array.isArray(rules) ? rules.length : null,
      })
    }

    const acceptedVersion =
      sql
        .prepare(
          `SELECT rowid AS rid, epoch, rules_json
             FROM taxonomy_version
            WHERE project_id = ? AND accepted = 1
            ORDER BY epoch DESC, rowid DESC
            LIMIT 1`
        )
        .get(projectId) ?? null

    const finalAcceptedEpoch = acceptedVersion ? Number(acceptedVersion.epoch) : null
    const finalAcceptedRules = acceptedVersion ? safeJson(acceptedVersion.rules_json, []) : []

    const finalEpochReport =
      finalAcceptedEpoch === null
        ? null
        : epochs.find((entry) => entry.epoch === finalAcceptedEpoch) ?? null

    let bestObserved = { epoch: null, trueHoldoutMean: null }
    for (const entry of epochs) {
      if (entry.trueHoldoutMean === null) continue
      if (
        bestObserved.trueHoldoutMean === null ||
        entry.trueHoldoutMean > bestObserved.trueHoldoutMean
      ) {
        bestObserved = { epoch: entry.epoch, trueHoldoutMean: entry.trueHoldoutMean }
      }
    }

    return {
      dbPath,
      projectId,
      project,
      holdoutSourceIndices,
      holdoutSampleIds,
      epochs,
      acceptedEpochCount: epochs.filter((entry) => entry.gatePassed).length,
      finalAccepted: {
        epoch: finalAcceptedEpoch,
        rules: finalAcceptedRules,
        ruleCount: Array.isArray(finalAcceptedRules) ? finalAcceptedRules.length : 0,
      },
      finalAcceptedHoldoutTrueMean: finalEpochReport?.trueHoldoutMean ?? null,
      bestObserved,
      graderTotalMismatchCount,
      missingHoldoutRows,
    }
  } finally {
    sql.close()
  }
}

/**
 * Read frontier.json + history.jsonl from an RRSI run directory.
 * @param {{runDir: string, holdoutN?: number}} args
 * @returns {object}
 */
export function readRrsiReport({ runDir, holdoutN = 20 }) {
  const frontierPath = `${runDir}/frontier.json`
  const historyPath = `${runDir}/history.jsonl`

  if (!existsSync(frontierPath)) {
    throw new Error(`RRSI frontier not found: ${frontierPath}`)
  }

  const frontier = safeJson(readFileSync(frontierPath, 'utf8'), {})

  const history = []
  if (existsSync(historyPath)) {
    const raw = readFileSync(historyPath, 'utf8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        history.push(JSON.parse(trimmed))
      } catch {
        // Skip a malformed line rather than failing the report.
      }
    }
  }

  const rawRounds = Array.isArray(frontier.rounds) ? frontier.rounds : []
  const rounds = rawRounds.map((round) => {
    const t = Number(round.t)
    const edits = history.filter((record) => Number(record.t) === t)
    return {
      t,
      trueHoldoutMean: finiteOrNull(round.S),
      dS: finiteOrNull(round.dS),
      dC: finiteOrNull(round.dC),
      accepted: round.accepted === true,
      evaluatedEdits: edits.length,
      acceptedEdits: edits.filter((record) => record.accepted === true).length,
    }
  })

  const means = rounds.map((round) => round.trueHoldoutMean).filter((value) => value !== null)
  let best = { t: null, trueHoldoutMean: null }
  for (const round of rounds) {
    if (round.trueHoldoutMean === null) continue
    if (best.trueHoldoutMean === null || round.trueHoldoutMean > best.trueHoldoutMean) {
      best = { t: round.t, trueHoldoutMean: round.trueHoldoutMean }
    }
  }

  return {
    runDir,
    frontierPath,
    historyPath,
    holdoutN,
    rounds,
    finalRoundMean: rounds.length > 0 ? rounds[rounds.length - 1].trueHoldoutMean : null,
    bestRound: best,
    acceptedRounds: rounds.filter((round) => round.accepted).length,
    evaluatedEdits: history.length,
    acceptedEdits: history.filter((record) => record.accepted === true).length,
    finalHarness: frontier.harness ?? null,
    bestHarness: frontier.best ?? null,
    bestScore: finiteOrNull(frontier.bestScore),
    currentScore: finiteOrNull(frontier.currentScore),
    roundMeansFinite: means.length,
  }
}
