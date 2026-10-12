/**
 * Simula orchestrator — taxonomy -> strategies -> generation -> decontamination.
 *
 * Faithful port of the reference simula/run_pipeline.py, adapted to run in-process
 * (no subprocess, no JWT). Runs live at runs/synthetic/<name>/ with the same
 * file artifacts (config.json, approved_factors.json, taxonomies.json,
 * strategies.json, outputs/generated.csv, progress.json, status.json).
 */

import fs from 'node:fs'
import path from 'node:path'
import { runPhase1 } from './taxonomy.js'
import { formulateStrategies, validateStrategies, writeStrategies } from './formulate.js'
import { runPhase2 } from './generate.js'
import { runDecontamination } from './decontam.js'

const RESERVED_LABEL_FACTOR = 'policy_violation_type'
const PHASE1_SAMPLE_PER_CLASS = 20

const DEFAULTS = {
  target_depth: 3,
  N_best_of_n: 5,
  k_scenarios: 5,
  complexity_ratio: 0.5,
  max_refine_iters: 3,
  max_children: 12,
  workers: 4,
  decontam_ngram: 13,
  decontam_jaccard: 0.8,
}

const TRANSCRIPT_COLUMNS = ['conversation_transcript', 'transcript', 'text', 'conversation']

function nowIso() {
  return new Date().toISOString()
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

// ── y composition (provider-neutral) ──────────────────────────────────────────

export function composeY(dangerCategory, mode = 'extend') {
  if (mode === 'free') {
    return 'A dataset of representative examples capturing the full variety of the source data.'
  }
  return (
    `A dataset of examples labeled as either "${dangerCategory}" or "other" ` +
    `for training a classifier. Examples are formatted as text and may be ` +
    `multilingual, contain emoji, and include [non-text message] tokens.`
  )
}

// ── minimal CSV ──────────────────────────────────────────────────────────────

function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else inQuotes = false
      } else field += c
    } else if (c === '"') inQuotes = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (c === '\r') {}
    else field += c
  }
  if (field.length || row.length) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.length && !(r.length === 1 && r[0] === ''))
}

function readCsvRows(filePath) {
  if (!fs.existsSync(filePath)) return { rows: [], col: null }
  const rows = parseCsv(fs.readFileSync(filePath, 'utf8'))
  if (!rows.length) return { rows: [], col: null }
  const header = rows[0]
  let col = null
  for (const c of TRANSCRIPT_COLUMNS) {
    const found = header.find((h) => h.toLowerCase() === c.toLowerCase())
    if (found) { col = found; break }
  }
  const data = rows.slice(1).map((r) => {
    const obj = {}
    header.forEach((h, j) => (obj[h] = r[j] ?? null))
    return obj
  })
  return { rows: data, col }
}

function extractTranscripts(rows, col) {
  if (!col) return []
  return rows.map((r) => r[col]).filter((v) => typeof v === 'string' && v.trim())
}

export function loadSeedData(runDir, dangerCategory) {
  const posPath = path.join(runDir, 'positives.csv')
  const negPath = path.join(runDir, 'negatives.csv')
  const fallbackNegPath = path.join(runDir, 'confident_safe_1k.csv')

  const pos = readCsvRows(posPath)
  let neg = readCsvRows(negPath)
  let usedNegPath = neg.rows.length ? negPath : null
  if (!neg.rows.length) {
    neg = readCsvRows(fallbackNegPath)
    usedNegPath = neg.rows.length ? fallbackNegPath : null
  }
  if (!pos.rows.length && !neg.rows.length) {
    throw new Error(`no seed rows found in ${posPath} or ${negPath} / ${fallbackNegPath}`)
  }

  const posSample = pos.rows.slice(0, PHASE1_SAMPLE_PER_CLASS).map((r) => ({ ...r, _seed_class: dangerCategory }))
  const negSample = neg.rows.slice(0, PHASE1_SAMPLE_PER_CLASS).map((r) => ({ ...r, _seed_class: 'safe' }))
  const phase1Sample = [...posSample, ...negSample]

  const allTranscripts = [...extractTranscripts(pos.rows, pos.col), ...extractTranscripts(neg.rows, neg.col)]

  const seedPaths = []
  if (fs.existsSync(posPath)) seedPaths.push(posPath)
  if (usedNegPath) seedPaths.push(usedNegPath)

  return { phase1Sample, allTranscripts, seedPaths }
}

function loadApprovedFactors(runDir) {
  const p = path.join(runDir, 'approved_factors.json')
  if (!fs.existsSync(p)) throw new Error(`missing ${p}`)
  const raw = readJson(p)
  const items = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw.approved_factors || raw.factors || []) : (Array.isArray(raw) ? raw : [])
  const seen = new Set()
  const ordered = []
  for (const it of items) {
    let name
    if (typeof it === 'string') name = it.trim().toLowerCase().replace(/ /g, '_')
    else if (it && typeof it === 'object') name = String(it.name || '').trim().toLowerCase().replace(/ /g, '_')
    else continue
    if (!name || seen.has(name)) continue
    seen.add(name)
    ordered.push(name)
  }
  if (!seen.has(RESERVED_LABEL_FACTOR)) ordered.unshift(RESERVED_LABEL_FACTOR)
  return ordered
}

function writeProgress(runDir, phase, done = 0, total = 0, extra = {}) {
  const data = { phase, done, total, ...extra }
  atomicWriteJson(path.join(runDir, 'progress.json'), data)
}

function writeStatus(runDir, status, extra = {}) {
  atomicWriteJson(path.join(runDir, 'status.json'), { status, updated_at: nowIso(), ...extra })
}

// ── pipeline runner ──────────────────────────────────────────────────────────

export async function runPipeline(runDir, opts = {}) {
  const config = readJson(path.join(runDir, 'config.json'))
  const approvedFactors = loadApprovedFactors(runDir)
  const dangerCategory = String(config.danger_category)
  const numPositives = Number(config.num_positives || 0)
  const numNegatives = Number(config.num_negatives || 0)
  const targetPerScope = { safe: numNegatives, [dangerCategory.toLowerCase()]: numPositives }
  if (numPositives + numNegatives <= 0) throw new Error('num_positives + num_negatives must be > 0')
  const targetNPerClass = Math.max(numPositives, numNegatives)
  const y = composeY(dangerCategory, config.mode)

  writeStatus(runDir, 'running', { started_at: nowIso() })

  const { phase1Sample, allTranscripts, seedPaths } = loadSeedData(runDir, dangerCategory)

  const taxPath = path.join(runDir, 'taxonomies.json')
  const stratPath = path.join(runDir, 'strategies.json')

  // Phase 1: taxonomy (resume: reuse persisted taxonomies)
  let taxonomies
  if (opts.resume && fs.existsSync(taxPath)) {
    const blob = readJson(taxPath)
    taxonomies = blob && typeof blob.taxonomies === 'object' ? blob.taxonomies : blob
    writeProgress(runDir, 'building_taxonomy', approvedFactors.length, approvedFactors.length)
  } else {
    writeProgress(runDir, 'building_taxonomy', 0, approvedFactors.length)
    taxonomies = await runPhase1(runDir, y, phase1Sample, approvedFactors, dangerCategory, {
      targetDepth: Number(config.target_depth ?? DEFAULTS.target_depth),
      N_best_of_n: Number(config.N_best_of_n ?? DEFAULTS.N_best_of_n),
      maxChildren: Number(config.max_children ?? DEFAULTS.max_children),
      workers: Number(config.workers ?? DEFAULTS.workers),
    })
    atomicWriteJson(taxPath, {
      y, danger_category: dangerCategory, generated_at: nowIso(), taxonomies,
    })
  }

  // Formulate (resume: reuse persisted strategies)
  let strategies
  if (opts.resume && fs.existsSync(stratPath)) {
    const blob = readJson(stratPath)
    strategies = blob && Array.isArray(blob.strategies) ? blob.strategies : blob
    writeProgress(runDir, 'formulating_strategies', 1, 1)
  } else {
    writeProgress(runDir, 'formulating_strategies', 0, 1)
    strategies = await formulateStrategies(y, taxonomies, dangerCategory, targetNPerClass, {})
    validateStrategies(strategies, taxonomies, dangerCategory)
    writeStrategies(runDir, { y, danger_category: dangerCategory, target_n_per_class: targetNPerClass, generated_at: nowIso(), strategies })
    writeProgress(runDir, 'formulating_strategies', 1, 1)
  }

  // Phase 2: generation (runPhase2 resumes internally from generated.csv)
  writeProgress(runDir, 'generating', 0, numPositives + numNegatives)
  const summary = await runPhase2({
    runDir,
    taxonomies,
    strategies,
    targetPerScope,
    dangerCategory,
    seedTextsForDedup: allTranscripts,
    complexityRatio: Number(config.complexity_ratio ?? DEFAULTS.complexity_ratio),
    kScenarios: Number(config.k_scenarios ?? DEFAULTS.k_scenarios),
    maxRefineIters: Number(config.max_refine_iters ?? DEFAULTS.max_refine_iters),
    maxWorkers: Number(config.workers ?? DEFAULTS.workers),
  })

  // Decontamination
  writeProgress(runDir, 'decontamination', 0, 1)
  const generatedCsv = path.join(runDir, 'outputs', 'generated.csv')
  let decontamStats = null
  if (fs.existsSync(generatedCsv)) {
    decontamStats = runDecontamination(generatedCsv, seedPaths, {
      ngram: Number(config.decontam_ngram ?? DEFAULTS.decontam_ngram),
      jaccard: Number(config.decontam_jaccard ?? DEFAULTS.decontam_jaccard),
      outputLogPath: path.join(runDir, 'decontamination_log.jsonl'),
      outputCsvPath: path.join(runDir, 'outputs', 'generated_clean.csv'),
    })
  }
  writeProgress(runDir, 'decontamination', 1, 1, ...(decontamStats ? [decontamStats] : []))

  writeProgress(runDir, 'done', 1, 1)
  writeStatus(runDir, 'success', { phase_completed: opts.resume ? 'resume' : 'full' })
  return { summary, decontamStats, output_csv: generatedCsv }
}
