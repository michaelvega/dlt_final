#!/usr/bin/env node
/**
 * Head-to-head: dataset-learning-v2 (dock-only APO) vs RRSI.
 *
 * Both arms evaluate the SAME 20 holdout rows from the 101-row ResearchRubrics
 * CSV, with the same student/grader model (LLM_MODEL) and the same metric:
 *
 *   per-row score = clamp(grader raw points, 0, trueTotal) / trueTotal
 *   trueTotal     = sum of POSITIVE rubric weights
 *
 * The grader-reported total is not used when the rubric has positive weights.
 *
 * Usage (paid LLM calls):
 *   cd /Users/silibama/Documents/procept-foundry-demo
 *   LLM_MODEL=google/gemini-2.5-flash-lite LLM_MAX_TOKENS=32768 \
 *     node experiments/head-to-head/run.js
 *
 * No-key preflight (no LLM calls):
 *   node experiments/head-to-head/run.js --check
 *
 * Optional:
 *   --arm=both|v2|rrsi   run only one arm (default both)
 *   --help
 *
 * OPENROUTER_API_KEY is read from the environment or the repo-root .env.
 * Nothing here prints or stores the key.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { config as loadEnv } from 'dotenv'

import {
  CSV_PATH,
  DATASET_ROW_COUNT,
  DEFAULT_LLM_MAX_TOKENS,
  EPOCHS,
  EXPECTED_HOLDOUT_SOURCE_INDICES,
  HOLDOUT_PCT,
  LOG_PATH,
  OUT_DIR,
  REPO_ROOT,
  RRSI_BETA0,
  RRSI_BETA1,
  RRSI_ENGINE_PATH,
  RRSI_K,
  RRSI_META_PATH,
  RRSI_RUN_DIR,
  RRSI_RUN_NAME,
  RRSI_T,
  SUMMARY_PATH,
  V2_CHECK_DB_PATH,
  V2_DB_PATH,
  V2_PROJECT_CONFIG,
  V2_PROJECT_ID,
} from './config.js'
import { loadHoldoutRows, prepareDataset, simulateV2HoldoutIndices } from './csv.js'
import { readRrsiReport, readV2Report } from './v2-report.js'

// Load the repo-root .env explicitly so the script works from any cwd.
loadEnv({ path: resolve(REPO_ROOT, '.env'), quiet: true })

class PreflightError extends Error {}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { arm: 'both', check: false, help: false }
  for (const arg of argv) {
    if (arg === '--check') options.check = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg.startsWith('--arm=')) options.arm = arg.slice('--arm='.length)
    else throw new PreflightError(`Unknown argument: ${arg} (try --help)`)
  }
  if (!['both', 'v2', 'rrsi'].includes(options.arm)) {
    throw new PreflightError(`--arm must be both, v2 or rrsi (got "${options.arm}")`)
  }
  return options
}

function printHelp() {
  console.log(`Head-to-head: dataset-learning-v2 (h2h-v2) vs RRSI (h2h-rrsi)

Usage:
  node experiments/head-to-head/run.js [--arm=both|v2|rrsi]
  node experiments/head-to-head/run.js --check     # no LLM calls

Environment:
  OPENROUTER_API_KEY   required for a paid run (not printed)
  LLM_MODEL            required, e.g. google/gemini-2.5-flash-lite
  LLM_MAX_TOKENS       defaults to ${DEFAULT_LLM_MAX_TOKENS}
  LLM_BASE_URL         defaults to https://openrouter.ai/api/v1

Optional paths:
  H2H_CSV_PATH, H2H_OUT_DIR, H2H_V2_DB, H2H_RRSI_ENGINE, H2H_RRSI_RUNS_DIR

Artifacts:
  ${SUMMARY_PATH}
  ${LOG_PATH}
  ${V2_DB_PATH}
  ${RRSI_RUN_DIR}/frontier.json
  ${RRSI_RUN_DIR}/history.jsonl
`)
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function createLogger(path) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '')
  return function log(message) {
    const line = `[${new Date().toISOString()}] ${message}`
    console.log(line)
    appendFileSync(path, line + '\n')
  }
}

function sameArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

function errorMessage(error) {
  return error instanceof Error ? (error.stack || error.message) : String(error)
}

function writeSummary(summary) {
  mkdirSync(dirname(SUMMARY_PATH), { recursive: true })
  writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8')
}

function buildHoldoutInfo(v2Report, rrsiRows) {
  const rrsiIndices = rrsiRows.map((row) => row.sourceIndex)
  const rrsiIds = rrsiRows.map((row) => row.id)
  const v2Indices = v2Report ? v2Report.holdoutSourceIndices : null
  const v2Ids = v2Report ? v2Report.holdoutSampleIds : null

  return {
    expectedSourceIndices: [...EXPECTED_HOLDOUT_SOURCE_INDICES],
    sourceIndices: [...EXPECTED_HOLDOUT_SOURCE_INDICES],
    sampleIds: rrsiIds,
    v2: {
      sourceIndices: v2Indices,
      sampleIds: v2Ids,
      matchesExpected: v2Indices ? sameArray(v2Indices, EXPECTED_HOLDOUT_SOURCE_INDICES) : null,
    },
    rrsi: {
      sourceIndices: rrsiIndices,
      sampleIds: rrsiIds,
      matchesExpected: sameArray(rrsiIndices, EXPECTED_HOLDOUT_SOURCE_INDICES),
    },
    sameRows: v2Ids ? sameArray(v2Ids, rrsiIds) : null,
  }
}

// ---------------------------------------------------------------------------
// v2 arm
// ---------------------------------------------------------------------------

async function runV2Arm({ log, csvText, rrsiRows }) {
  rmSync(V2_DB_PATH, { force: true })
  process.env.DL_DB_PATH = V2_DB_PATH

  const db = await import(
    pathToFileURL(resolve(REPO_ROOT, 'src/dataset-learning-v2/db.js')).href
  )
  const engine = await import(
    pathToFileURL(resolve(REPO_ROOT, 'src/dataset-learning-v2/engine.js')).href
  )
  if (typeof engine.runAll !== 'function') {
    throw new PreflightError('dataset-learning-v2 engine has no runAll export')
  }

  log(`[v2] fresh DB: ${V2_DB_PATH}`)
  const project = await engine.createProject({ ...V2_PROJECT_CONFIG })
  log(
    `[v2] project ${project.id}: rubric_column=${project.rubric_column} ` +
      `sample_answer_column=${project.sample_answer_column ?? 'null'} ` +
      `open_ended=${project.open_ended} holdout_pct=${project.holdout_pct} edit_budget=${project.edit_budget}`
  )

  const upload = await engine.uploadCsv(V2_PROJECT_ID, csvText)
  await engine.seedInitialTaxonomy(V2_PROJECT_ID)
  log(
    `[v2] upload: ${upload.totalRows} rows, ${upload.holdoutCount} holdout / ${upload.poolCount} pool`
  )

  // Verify the engine's deterministic split before spending any money.
  const datasetRows = db.getRows(V2_PROJECT_ID)
  const holdout = datasetRows
    .filter((row) => row.split === 'holdout')
    .sort((a, b) => a.source_index - b.source_index)
  const actualIndices = holdout.map((row) => row.source_index)
  const actualIds = holdout.map((row) => String(row.payload?.sample_id ?? row.source_index))
  const expectedIds = rrsiRows.map((row) => row.id)

  if (!sameArray(actualIndices, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
    throw new PreflightError(
      `v2 holdout source indices differ.\n  expected: ${JSON.stringify([
        ...EXPECTED_HOLDOUT_SOURCE_INDICES,
      ])}\n  actual:   ${JSON.stringify(actualIndices)}`
    )
  }
  if (!sameArray(actualIds, expectedIds)) {
    throw new PreflightError(
      `v2/RRSI holdout rows differ.\n  v2 sample ids:   ${JSON.stringify(actualIds)}\n  RRSI sample ids: ${JSON.stringify(expectedIds)}`
    )
  }
  log(`[v2] split verified: ${actualIndices.length} holdout source indices match the shared holdout`)

  const startedAt = Date.now()
  const result = await engine.runAll(V2_PROJECT_ID, EPOCHS, { showDockToRewriter: true })
  const elapsedSeconds = (Date.now() - startedAt) / 1000
  log(`[v2] runAll finished ${result.epochs.length} epoch(s) in ${elapsedSeconds.toFixed(1)}s`)

  for (const epoch of result.epochs) {
    log(
      `[v2] epoch ${epoch.epoch}: ${epoch.status} engine_metric=${Number(epoch.metric).toFixed(4)} ` +
        `prev=${Number(epoch.prevMetric).toFixed(4)} repairs=${epoch.repairs} regressions=${epoch.regressions} ` +
        `rules ${epoch.ruleCountBefore}->${epoch.ruleCountAfter} edits=${epoch.editsApplied}`
    )
  }

  const report = readV2Report({ dbPath: V2_DB_PATH, projectId: V2_PROJECT_ID })

  if (!sameArray(report.holdoutSourceIndices, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
    log(
      `[v2] WARNING: post-run holdout source indices differ: ${JSON.stringify(
        report.holdoutSourceIndices
      )}`
    )
  }
  if (!sameArray(report.holdoutSampleIds, expectedIds)) {
    log('[v2] WARNING: post-run holdout sample_id rows differ from the RRSI holdout')
  }

  // A 3-strike restart resets the DB, so early epochs can disappear from it.
  const dbEpochNumbers = new Set(report.epochs.map((entry) => entry.epoch))
  const missingEpochs = result.epochs
    .map((entry) => entry.epoch)
    .filter((epochNumber) => !dbEpochNumbers.has(epochNumber))
  if (missingEpochs.length > 0) {
    log(
      `[v2] WARNING: epoch(s) ${missingEpochs.join(', ')} were reset by a restart and are absent from ${V2_DB_PATH}`
    )
  }

  for (const epoch of report.epochs) {
    const meanText =
      epoch.trueHoldoutMean === null ? 'n/a' : epoch.trueHoldoutMean.toFixed(6)
    log(
      `[v2] epoch ${epoch.epoch} true holdout mean=${meanText} n=${epoch.holdoutN} ` +
        `gate=${epoch.gatePassed ? 'accepted' : 'rejected'} repairs=${epoch.repairs} regressions=${epoch.regressions}`
    )
  }
  if (report.graderTotalMismatchCount > 0) {
    log(
      `[v2] WARNING: ${report.graderTotalMismatchCount} row(s) had a grader-reported total that ` +
        `differed from the rubric's positive-weight sum; the report used the rubric sum.`
    )
  }

  return {
    projectId: V2_PROJECT_ID,
    dbPath: V2_DB_PATH,
    config: {
      ...V2_PROJECT_CONFIG,
      output_format: V2_PROJECT_CONFIG.output_format,
    },
    upload,
    holdout: {
      sourceIndices: report.holdoutSourceIndices,
      sampleIds: report.holdoutSampleIds,
      n: report.holdoutSourceIndices.length,
    },
    // Also expose these at the top level; buildHoldoutInfo() reads them.
    holdoutSourceIndices: report.holdoutSourceIndices,
    holdoutSampleIds: report.holdoutSampleIds,
    epochs: report.epochs,
    acceptedEpochCount: report.acceptedEpochCount,
    engineEpochCount: result.epochs.length,
    engineAcceptedEpochCount: result.epochs.filter((entry) => entry.gatePassed).length,
    finalAccepted: report.finalAccepted,
    finalAcceptedHoldoutTrueMean: report.finalAcceptedHoldoutTrueMean,
    bestObserved: report.bestObserved,
    missingEpochsAfterRestart: missingEpochs,
    graderTotalMismatchCount: report.graderTotalMismatchCount,
    missingHoldoutRows: report.missingHoldoutRows,
    engineRunEpochs: result.epochs,
    elapsedSeconds,
  }
}

// ---------------------------------------------------------------------------
// RRSI arm
// ---------------------------------------------------------------------------

async function runRrsiArm({ log, rrsiRows }) {
  if (!existsSync(RRSI_ENGINE_PATH)) {
    throw new PreflightError(`RRSI engine not found: ${RRSI_ENGINE_PATH}`)
  }

  rmSync(RRSI_RUN_DIR, { recursive: true, force: true })
  const meta = {
    generatedAt: new Date().toISOString(),
    runName: RRSI_RUN_NAME,
    enginePath: RRSI_ENGINE_PATH,
    runDir: RRSI_RUN_DIR,
    holdoutCount: rrsiRows.length,
    holdoutSourceIndices: rrsiRows.map((row) => row.sourceIndex),
    holdoutSampleIds: rrsiRows.map((row) => row.id),
    config: { T: RRSI_T, k: RRSI_K, beta0: RRSI_BETA0, beta1: RRSI_BETA1 },
    note:
      'Rows selected by source index with the head-to-head local CSV parser, not loadHoldout().',
  }
  mkdirSync(dirname(RRSI_META_PATH), { recursive: true })
  writeFileSync(RRSI_META_PATH, JSON.stringify(meta, null, 2) + '\n', 'utf8')
  log(`[rrsi] run dir: ${RRSI_RUN_DIR}`)
  log(
    `[rrsi] holdout: ${rrsiRows.length} rows at source indices ${JSON.stringify(
      meta.holdoutSourceIndices
    )}`
  )

  const engine = await import(pathToFileURL(RRSI_ENGINE_PATH).href)
  if (typeof engine.run !== 'function') {
    throw new PreflightError('RRSI engine has no run export')
  }

  // Import the fixed domain helpers explicitly too, so a missing/broken
  // domain.js fails before the first paid call.
  const domainPath = resolve(dirname(RRSI_ENGINE_PATH), 'domain.js')
  if (!existsSync(domainPath)) {
    throw new PreflightError(`RRSI domain helpers not found: ${domainPath}`)
  }
  const domain = await import(pathToFileURL(domainPath).href)
  if (typeof domain.evaluate !== 'function' || typeof domain.analyze !== 'function') {
    throw new PreflightError('RRSI domain helpers have no evaluate/analyze exports')
  }
  log('[rrsi] fixed domain helpers loaded (evaluate/analyze)')

  const startedAt = Date.now()
  const result = await engine.run(rrsiRows, {
    T: RRSI_T,
    k: RRSI_K,
    beta0: RRSI_BETA0,
    beta1: RRSI_BETA1,
    name: RRSI_RUN_NAME,
  })
  const elapsedSeconds = (Date.now() - startedAt) / 1000
  log(`[rrsi] run finished ${result.rounds.length} round(s) in ${elapsedSeconds.toFixed(1)}s`)

  const report = readRrsiReport({ runDir: RRSI_RUN_DIR, holdoutN: rrsiRows.length })

  for (const round of report.rounds) {
    const meanText =
      round.trueHoldoutMean === null ? 'n/a' : round.trueHoldoutMean.toFixed(6)
    log(
      `[rrsi] round ${round.t}: true holdout mean=${meanText} dS=${formatMean(round.dS)} ` +
        `accepted=${round.accepted ? 'yes' : 'no'} accepted_edits=${round.acceptedEdits}/${round.evaluatedEdits}`
    )
  }
  log(
    `[rrsi] accepted rounds=${report.acceptedRounds}/${report.rounds.length} ` +
      `accepted edits=${report.acceptedEdits}/${report.evaluatedEdits}`
  )

  return {
    name: RRSI_RUN_NAME,
    enginePath: RRSI_ENGINE_PATH,
    runDir: RRSI_RUN_DIR,
    frontierPath: report.frontierPath,
    historyPath: report.historyPath,
    metaPath: RRSI_META_PATH,
    config: {
      T: RRSI_T,
      k: RRSI_K,
      beta0: RRSI_BETA0,
      beta1: RRSI_BETA1,
    },
    holdout: {
      sourceIndices: rrsiRows.map((row) => row.sourceIndex),
      sampleIds: rrsiRows.map((row) => row.id),
      n: rrsiRows.length,
    },
    rounds: report.rounds,
    finalRoundMean: report.finalRoundMean,
    bestRound: report.bestRound,
    acceptedRounds: report.acceptedRounds,
    evaluatedEdits: report.evaluatedEdits,
    acceptedEdits: report.acceptedEdits,
    finalHarness: report.finalHarness ?? result.harness ?? null,
    bestHarness: report.bestHarness,
    bestScore: report.bestScore,
    currentScore: report.currentScore,
    engineHarness: result.harness ?? null,
    elapsedSeconds,
  }
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function buildComparison(summary) {
  const v2Final = summary.v2?.finalAcceptedHoldoutTrueMean ?? null
  const rrsiFinal = summary.rrsi?.finalRoundMean ?? null
  const v2Best = summary.v2?.bestObserved?.trueHoldoutMean ?? null
  const rrsiBest = summary.rrsi?.bestRound?.trueHoldoutMean ?? null

  let delta = null
  let winner = null
  if (v2Final !== null && rrsiFinal !== null) {
    delta = rrsiFinal - v2Final
    if (Math.abs(delta) < 1e-12) winner = 'tie'
    else winner = delta > 0 ? 'rrsi' : 'v2'
  }

  return {
    metric: 'truePositiveWeightHoldoutMean',
    v2FinalAcceptedHoldoutMean: v2Final,
    rrsiFinalRoundMean: rrsiFinal,
    deltaRrsiMinusV2: delta,
    winnerByFinal: winner,
    v2BestObservedHoldoutMean: v2Best,
    v2BestObservedEpoch: summary.v2?.bestObserved?.epoch ?? null,
    rrsiBestRoundMean: rrsiBest,
    rrsiBestRound: summary.rrsi?.bestRound?.t ?? null,
    holdoutIdentical: summary.holdout?.sameRows ?? null,
    note:
      v2Final === null || rrsiFinal === null
        ? 'Partial run: one arm has no final holdout mean.'
        : 'Positive values mean RRSI scored higher on the shared 20-row holdout.',
  }
}

// ---------------------------------------------------------------------------
// No-key preflight
// ---------------------------------------------------------------------------

async function runCheck({ log, csvText, prepared, rrsiRows }) {
  log('[check] parsing CSV and simulating the v2 split (no LLM calls)')

  if (prepared.rows.length !== DATASET_ROW_COUNT) {
    throw new PreflightError(
      `CSV has ${prepared.rows.length} unique data rows; expected ${DATASET_ROW_COUNT}`
    )
  }

  const simulated = simulateV2HoldoutIndices(prepared.rows.length, HOLDOUT_PCT)
  if (!sameArray(simulated, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
    throw new PreflightError(
      `Simulated v2 holdout ${JSON.stringify(simulated)} != expected ${JSON.stringify([
        ...EXPECTED_HOLDOUT_SOURCE_INDICES,
      ])}`
    )
  }
  log(`[check] simulated v2 holdout ok: ${JSON.stringify(simulated)}`)

  const rrsiIndices = rrsiRows.map((row) => row.sourceIndex)
  if (!sameArray(rrsiIndices, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
    throw new PreflightError('RRSI loader did not return the expected source indices')
  }
  if (new Set(rrsiRows.map((row) => row.id)).size !== rrsiRows.length) {
    throw new PreflightError('RRSI holdout sample_id values are not unique')
  }
  log(`[check] RRSI loader ok: ${rrsiRows.length} rows, unique sample_id values`)

  // Exercise the actual upload/split path in a throwaway DB.
  rmSync(V2_CHECK_DB_PATH, { force: true })
  process.env.DL_DB_PATH = V2_CHECK_DB_PATH
  const db = await import(
    pathToFileURL(resolve(REPO_ROOT, 'src/dataset-learning-v2/db.js')).href
  )
  const engine = await import(
    pathToFileURL(resolve(REPO_ROOT, 'src/dataset-learning-v2/engine.js')).href
  )
  if (typeof engine.runAll !== 'function') {
    throw new PreflightError('dataset-learning-v2 engine has no runAll export')
  }

  const project = await engine.createProject({ ...V2_PROJECT_CONFIG })
  const upload = await engine.uploadCsv(V2_PROJECT_ID, csvText)
  await engine.seedInitialTaxonomy(V2_PROJECT_ID)

  const rows = db.getRows(V2_PROJECT_ID)
  const holdout = rows
    .filter((row) => row.split === 'holdout')
    .sort((a, b) => a.source_index - b.source_index)
  const actualIndices = holdout.map((row) => row.source_index)
  const actualIds = holdout.map((row) => String(row.payload?.sample_id ?? row.source_index))

  if (!sameArray(actualIndices, EXPECTED_HOLDOUT_SOURCE_INDICES)) {
    throw new PreflightError(
      `v2 upload holdout ${JSON.stringify(actualIndices)} != expected ${JSON.stringify([
        ...EXPECTED_HOLDOUT_SOURCE_INDICES,
      ])}`
    )
  }
  if (!sameArray(actualIds, rrsiRows.map((row) => row.id))) {
    throw new PreflightError('v2 upload and RRSI loader selected different sample_id rows')
  }
  log(
    `[check] v2 upload ok: project=${project.id} total=${upload.totalRows} ` +
      `holdout=${upload.holdoutCount} pool=${upload.poolCount}`
  )

  if (!existsSync(RRSI_ENGINE_PATH)) {
    throw new PreflightError(`RRSI engine not found: ${RRSI_ENGINE_PATH}`)
  }
  const rrsiEngine = await import(pathToFileURL(RRSI_ENGINE_PATH).href)
  if (typeof rrsiEngine.run !== 'function') {
    throw new PreflightError('RRSI engine has no run export')
  }
  const domainPath = resolve(dirname(RRSI_ENGINE_PATH), 'domain.js')
  if (!existsSync(domainPath)) {
    throw new PreflightError(`RRSI domain helpers not found: ${domainPath}`)
  }
  const domain = await import(pathToFileURL(domainPath).href)
  if (typeof domain.evaluate !== 'function' || typeof domain.analyze !== 'function') {
    throw new PreflightError('RRSI domain helpers have no evaluate/analyze exports')
  }
  log(`[check] RRSI engine + fixed domain helpers import ok: ${RRSI_ENGINE_PATH}`)

  rmSync(V2_CHECK_DB_PATH, { force: true })
  log('[check] CHECK OK - no LLM calls were made')
  return true
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return 0
  }

  mkdirSync(OUT_DIR, { recursive: true })
  const log = createLogger(LOG_PATH)

  log('=== head-to-head: dataset-learning-v2 (h2h-v2) vs RRSI (h2h-rrsi) ===')
  log(`[preflight] cwd=${process.cwd()}`)
  log(`[preflight] CSV=${CSV_PATH}`)
  log(`[preflight] output=${OUT_DIR}`)
  log(`[preflight] v2 DB=${V2_DB_PATH}`)
  log(`[preflight] RRSI engine=${RRSI_ENGINE_PATH}`)
  log(`[preflight] RRSI run dir=${RRSI_RUN_DIR}`)

  const csvText = readFileSync(CSV_PATH, 'utf8')
  const prepared = prepareDataset(csvText)
  const rrsiRows = loadHoldoutRows(csvText)

  if (prepared.rows.length !== DATASET_ROW_COUNT) {
    throw new PreflightError(
      `CSV has ${prepared.rows.length} unique data rows; expected ${DATASET_ROW_COUNT}`
    )
  }
  if (rrsiRows.length !== EXPECTED_HOLDOUT_SOURCE_INDICES.length) {
    throw new PreflightError(
      `Loaded ${rrsiRows.length} holdout rows; expected ${EXPECTED_HOLDOUT_SOURCE_INDICES.length}`
    )
  }
  log(
    `[preflight] CSV ok: ${prepared.rows.length} rows, columns=${prepared.header.join(',')}; ` +
      `holdout=${rrsiRows.length}`
  )

  if (options.check) {
    await runCheck({ log, csvText, prepared, rrsiRows })
    return 0
  }

  const model = process.env.LLM_MODEL
  if (!model) {
    throw new PreflightError(
      'LLM_MODEL is not set. Example: LLM_MODEL=google/gemini-2.5-flash-lite node experiments/head-to-head/run.js'
    )
  }
  if (!process.env.LLM_MAX_TOKENS) {
    process.env.LLM_MAX_TOKENS = String(DEFAULT_LLM_MAX_TOKENS)
  }
  if (!process.env.OPENROUTER_API_KEY) {
    throw new PreflightError(
      'OPENROUTER_API_KEY is not set (add it to the repo-root .env or the environment).'
    )
  }

  const baseUrl = process.env.LLM_BASE_URL || 'https://openrouter.ai/api/v1'
  if (!/openrouter/i.test(baseUrl)) {
    log(`[preflight] WARNING: LLM_BASE_URL is not OpenRouter: ${baseUrl}`)
  } else {
    log('[preflight] OpenRouter endpoint configured')
  }

  const maxTokens = Number(process.env.LLM_MAX_TOKENS)
  if (maxTokens !== DEFAULT_LLM_MAX_TOKENS) {
    log(
      `[preflight] WARNING: LLM_MAX_TOKENS=${maxTokens} (the head-to-head spec uses ${DEFAULT_LLM_MAX_TOKENS})`
    )
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    status: 'partial',
    errors: [],
    experiment: {
      name: 'head-to-head',
      description:
        'dataset-learning-v2 dock-only APO vs RRSI on the same 20-row ResearchRubrics holdout',
      model,
      maxTokens,
      baseUrl,
      openrouter: /openrouter/i.test(baseUrl),
      epochs: EPOCHS,
      rrsi: { T: RRSI_T, k: RRSI_K, beta0: RRSI_BETA0, beta1: RRSI_BETA1 },
      metric:
        'per-row clamp(raw points, 0, trueTotal)/trueTotal; trueTotal = sum of positive rubric weights (grader-reported total not trusted)',
    },
    dataset: {
      path: CSV_PATH,
      rowCount: prepared.rows.length,
      columns: prepared.header,
      holdoutPct: HOLDOUT_PCT,
      expectedHoldoutSourceIndices: [...EXPECTED_HOLDOUT_SOURCE_INDICES],
    },
    holdout: null,
    v2: null,
    rrsi: null,
    comparison: null,
  }

  log(`[run] model=${model} max_tokens=${maxTokens}`)
  writeSummary(summary)

  let abortRemaining = false

  if (options.arm === 'both' || options.arm === 'v2') {
    try {
      summary.v2 = await runV2Arm({ log, csvText, rrsiRows })
      log('[run] v2 arm complete')
    } catch (error) {
      const message = errorMessage(error)
      summary.errors.push({ arm: 'v2', message })
      log(`[run] ERROR in v2 arm:\n${message}`)
      if (error instanceof PreflightError) abortRemaining = true
      try {
        const partial = readV2Report({ dbPath: V2_DB_PATH, projectId: V2_PROJECT_ID })
        summary.v2 = { partial: true, ...partial }
      } catch {
        // No usable DB.
      }
    }
    summary.holdout = buildHoldoutInfo(summary.v2, rrsiRows)
    summary.comparison = buildComparison(summary)
    writeSummary(summary)
  }

  if (!abortRemaining && (options.arm === 'both' || options.arm === 'rrsi')) {
    try {
      summary.rrsi = await runRrsiArm({ log, rrsiRows })
      log('[run] RRSI arm complete')
    } catch (error) {
      const message = errorMessage(error)
      summary.errors.push({ arm: 'rrsi', message })
      log(`[run] ERROR in RRSI arm:\n${message}`)
      try {
        summary.rrsi = {
          partial: true,
          ...readRrsiReport({ runDir: RRSI_RUN_DIR, holdoutN: rrsiRows.length }),
        }
      } catch {
        // No usable run directory.
      }
    }
    summary.holdout = buildHoldoutInfo(summary.v2, rrsiRows)
    summary.comparison = buildComparison(summary)
    writeSummary(summary)
  } else if (abortRemaining) {
    log('[run] remaining arm(s) skipped after a preflight error')
  }

  summary.status = summary.errors.length === 0 ? 'complete' : 'partial'
  summary.generatedAt = new Date().toISOString()
  summary.holdout = buildHoldoutInfo(summary.v2, rrsiRows)
  summary.comparison = buildComparison(summary)
  writeSummary(summary)

  log('=== summary ===')
  if (summary.v2) {
    log(
      `[summary] v2 final accepted epoch=${summary.v2.finalAccepted?.epoch ?? 'n/a'} ` +
        `true holdout mean=${formatMean(summary.v2.finalAcceptedHoldoutTrueMean)}`
    )
  }
  if (summary.rrsi) {
    log(
      `[summary] RRSI final round mean=${formatMean(summary.rrsi.finalRoundMean)} ` +
        `best=${formatMean(summary.rrsi.bestRound?.trueHoldoutMean)}`
    )
  }
  if (summary.comparison) {
    log(
      `[summary] delta (RRSI - v2)=${formatMean(summary.comparison.deltaRrsiMinusV2)} ` +
        `winner=${summary.comparison.winnerByFinal ?? 'n/a'}`
    )
  }
  log(`[summary] status=${summary.status}; wrote ${SUMMARY_PATH}`)
  log(`[summary] log=${LOG_PATH}`)

  return summary.errors.length === 0 ? 0 : 1
}

function formatMean(value) {
  if (value === null || value === undefined || value === '') return 'n/a'
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(6) : 'n/a'
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    const message = errorMessage(error)
    console.error(message)
    try {
      mkdirSync(OUT_DIR, { recursive: true })
      appendFileSync(LOG_PATH, `[${new Date().toISOString()}] FATAL: ${message}\n`)
    } catch {
      // Ignore logging failures.
    }
    process.exitCode = 1
  })
