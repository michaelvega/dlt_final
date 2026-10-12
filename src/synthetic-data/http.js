/**
 * HTTP routing for the synthetic-data (Simula) API.
 *
 * Runs live at runs/synthetic/<name>/ with the same file artifacts as the
 * reference pipeline. The pipeline runs in-process (fire-and-forget) on
 * approve-factors; progress/status are polled. No subprocess, no JWT.
 */

import fs from 'node:fs'
import path from 'node:path'
import { proposeFactorsOnly } from './taxonomy.js'
import { composeY, loadSeedData, runPipeline } from './pipeline.js'

const PREFIX = '/api/synthetic'
const BODY_CAP = 50 * 1024 * 1024 // 50MB
const RUNS_ROOT = path.resolve(import.meta.dirname, '..', '..', 'runs', 'synthetic')

const ACTIVE = new Set() // run names currently executing (in-process guard)

function runDirFor(name) {
  if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('invalid run name')
  return path.join(RUNS_ROOT, name)
}

function respond(res, payload) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function run(res, handler) {
  Promise.resolve()
    .then(handler)
    .then((payload) => {
      if (payload !== undefined) respond(res, payload)
    })
    .catch((err) => respond(res, { ok: false, error: err instanceof Error ? err.message : String(err) }))
  return true
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    let exceeded = false
    req.on('data', (chunk) => {
      if (exceeded) return
      body += chunk
      if (body.length > BODY_CAP) {
        exceeded = true
        req.destroy()
        reject(new Error('request body too large'))
      }
    })
    req.on('end', () => {
      if (exceeded) return
      try {
        resolve(JSON.parse(body || '{}'))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', (err) => reject(err))
  })
}

function requireObject(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body
  throw new Error('invalid request body')
}

function readJsonIfExists(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function listRuns() {
  const names = fs.existsSync(RUNS_ROOT) ? fs.readdirSync(RUNS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []
  const runs = names.map((name) => {
    const dir = path.join(RUNS_ROOT, name)
    const config = readJsonIfExists(path.join(dir, 'config.json'), {})
    const status = readJsonIfExists(path.join(dir, 'status.json'), { status: 'created' })
    const progress = readJsonIfExists(path.join(dir, 'progress.json'), { phase: 'pending', done: 0, total: 0 })
    return {
      name,
      dangerCategory: config.danger_category ?? null,
      numPositives: config.num_positives ?? 0,
      numNegatives: config.num_negatives ?? 0,
      status: status.status ?? 'created',
      phase: progress.phase ?? 'pending',
      done: progress.done ?? 0,
      total: progress.total ?? 0,
      updatedAt: status.updated_at ?? config.updated_at ?? null,
    }
  })
  return { runs }
}

function createRun(body) {
  const runName = String(body.runName || '').trim()
  if (!runName) throw new Error('runName is required')
  const dir = runDirFor(runName)
  if (fs.existsSync(dir)) throw new Error(`run "${runName}" already exists`)
  const mode = body.mode === 'free' ? 'free' : 'extend'
  const categoryColumn = String(body.categoryColumn || '').trim()
  const categoryValue = String(body.categoryValue || '').trim()
  const numSamples = Number(body.numSamples || 0)
  if (numSamples <= 0) throw new Error('numSamples must be > 0')
  const seedCsvText = String(body.seedCsvText || '')

  fs.mkdirSync(dir, { recursive: true })

  // Split the seed CSV into positives (target category) vs negatives (other).
  let positivesText = ''
  let negativesText = ''
  if (seedCsvText.trim()) {
    const { header, rows } = parseCsvText(seedCsvText)
    const posRows = []
    const negRows = []
    for (const r of rows) {
      if (mode === 'extend' && categoryColumn) {
        const v = String(r[categoryColumn] ?? '').trim()
        if (v.toLowerCase() === categoryValue.toLowerCase()) posRows.push(r)
        else negRows.push(r)
      } else {
        posRows.push(r)
      }
    }
    positivesText = stringifyCsv(header, posRows)
    negativesText = stringifyCsv(header, negRows)
  }

  const dangerCategory = mode === 'extend' ? (categoryValue || 'target') : 'representative'

  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      mode,
      category_column: categoryColumn,
      category_value: categoryValue,
      danger_category: dangerCategory,
      num_positives: numSamples,
      num_negatives: 0,
      generation_mode: 'mixed',
      target_depth: Number(body.targetDepth || 3),
      N_best_of_n: Number(body.N_best_of_n || 5),
      k_scenarios: Number(body.kScenarios || 5),
      complexity_ratio: Number(body.complexityRatio || 0.5),
      max_refine_iters: Number(body.maxRefineIters || 3),
      max_children: Number(body.maxChildren || 12),
      workers: Number(body.workers || 4),
      seed_factors: body.seedFactors || [],
      created_at: new Date().toISOString(),
    }, null, 2),
    'utf8',
  )
  if (positivesText) fs.writeFileSync(path.join(dir, 'positives.csv'), positivesText, 'utf8')
  if (negativesText) fs.writeFileSync(path.join(dir, 'negatives.csv'), negativesText, 'utf8')
  fs.writeFileSync(path.join(dir, 'approved_factors.json'), JSON.stringify({ factors: [] }), 'utf8')
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ status: 'created', updated_at: new Date().toISOString() }), 'utf8')
  return { ok: true, name: runName }
}

// Minimal RFC-4180 CSV parse/serialize (quoted fields, embedded newlines/commas).
function parseCsvText(text) {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inQuotes) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++ } else inQuotes = false }
      else field += c
      continue
    }
    if (c === '"') { inQuotes = true; continue }
    if (c === ',') { row.push(field); field = ''; continue }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue }
    if (c === '\r') { if (s[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; continue }
    field += c
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  const clean = rows.filter((r) => !(r.length === 1 && r[0].trim() === ''))
  const header = clean[0] || []
  const data = clean.slice(1).map((r) => Object.fromEntries(header.map((h, j) => [h, r[j] ?? null])))
  return { header, rows: data }
}

function stringifyCsv(header, rows) {
  if (!header || !rows || rows.length === 0) return ''
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }
  return [header.map(esc).join(','), ...rows.map((r) => header.map((h) => esc(r[h])).join(','))].join('\n') + '\n'
}

async function proposeFactors(name, body) {
  const dir = runDirFor(name)
  const config = readJsonIfExists(path.join(dir, 'config.json'), {})
  const dangerCategory = String(config.danger_category || 'unsafe')
  const y = composeY(dangerCategory, config.mode)
  const { phase1Sample } = loadSeedData(dir, dangerCategory)
  const seedFactors = Array.isArray(body.seedFactors) ? body.seedFactors : (config.seed_factors || [])
  const factors = await proposeFactorsOnly(y, phase1Sample, seedFactors, {})
  // Persist the proposed factors so they survive a reload.
  fs.writeFileSync(path.join(dir, 'proposed_factors.json'), JSON.stringify({ factors }, null, 2), 'utf8')
  return { factors }
}

function approveFactors(name, body) {
  const dir = runDirFor(name)
  const factors = Array.isArray(body.factors) ? body.factors : null
  if (!factors) throw new Error('factors is required')
  fs.writeFileSync(path.join(dir, 'approved_factors.json'), JSON.stringify({ factors }), 'utf8')
  if (ACTIVE.has(name)) throw new Error('run already in progress')
  ACTIVE.add(name)
  runPipeline(dir, {}).catch((e) => {
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ status: 'failed', error: e?.message || String(e), updated_at: new Date().toISOString() }), 'utf8')
  }).finally(() => ACTIVE.delete(name))
  return { ok: true }
}

function getProgress(name) {
  return readJsonIfExists(path.join(runDirFor(name), 'progress.json'), { phase: 'pending', done: 0, total: 0 })
}

function getStatus(name) {
  return readJsonIfExists(path.join(runDirFor(name), 'status.json'), { status: 'created' })
}

function getRun(name) {
  const dir = runDirFor(name)
  const config = readJsonIfExists(path.join(dir, 'config.json'), {})
  const status = readJsonIfExists(path.join(dir, 'status.json'), { status: 'created' })
  const progress = readJsonIfExists(path.join(dir, 'progress.json'), { phase: 'pending', done: 0, total: 0 })
  const taxonomies = readJsonIfExists(path.join(dir, 'taxonomies.json'), null)
  const strategies = readJsonIfExists(path.join(dir, 'strategies.json'), null)
  const proposed = readJsonIfExists(path.join(dir, 'proposed_factors.json'), null)
  return {
    name,
    mode: config.mode ?? 'extend',
    dangerCategory: config.danger_category ?? null,
    categoryColumn: config.category_column ?? null,
    categoryValue: config.category_value ?? null,
    numPositives: config.num_positives ?? 0,
    numNegatives: config.num_negatives ?? 0,
    status: status.status ?? 'created',
    phase: progress.phase ?? 'pending',
    done: progress.done ?? 0,
    total: progress.total ?? 0,
    error: status.error ?? null,
    hasTaxonomies: !!taxonomies,
    hasStrategies: !!strategies,
    proposedFactors: proposed?.factors ?? null,
  }
}

function getPreview(name) {
  const dir = runDirFor(name)
  const clean = path.join(dir, 'outputs', 'generated_clean.csv')
  const gen = path.join(dir, 'outputs', 'generated.csv')
  const csvPath = fs.existsSync(clean) ? clean : (fs.existsSync(gen) ? gen : null)
  if (!csvPath) return { rows: [], count: 0, header: [] }
  const text = fs.readFileSync(csvPath, 'utf8')
  const { header, rows } = parseCsvText(text)
  const previewRows = rows.slice(0, 500)
  return { rows: previewRows, count: previewRows.length, total: rows.length, header }
}

function download(name, res) {
  const dir = runDirFor(name)
  const clean = path.join(dir, 'outputs', 'generated_clean.csv')
  const gen = path.join(dir, 'outputs', 'generated.csv')
  const csvPath = fs.existsSync(clean) ? clean : gen
  if (!fs.existsSync(csvPath)) {
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'no generated csv' }))
    return true
  }
  res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="${name}.csv"` })
  res.end(fs.readFileSync(csvPath))
  return true
}

function stop(name) {
  const dir = runDirFor(name)
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ status: 'cancelled', updated_at: new Date().toISOString() }), 'utf8')
  return { ok: true }
}

function resumeSyntheticRun(name) {
  const dir = runDirFor(name)
  if (ACTIVE.has(name)) throw new Error('run already in progress')
  ACTIVE.add(name)
  runPipeline(dir, { resume: true }).catch((e) => {
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ status: 'failed', error: e?.message || String(e), updated_at: new Date().toISOString() }), 'utf8')
  }).finally(() => ACTIVE.delete(name))
  return { ok: true }
}

function renameSyntheticRun(name, body) {
  const newName = String(body.newName || '').trim()
  if (!newName) throw new Error('newName is required')
  const src = runDirFor(name)
  const dst = runDirFor(newName)
  if (!fs.existsSync(src)) throw new Error('run not found')
  if (fs.existsSync(dst)) throw new Error(`run "${newName}" already exists`)
  fs.renameSync(src, dst)
  if (ACTIVE.has(name)) { ACTIVE.delete(name); ACTIVE.add(newName) }
  return { ok: true, name: newName }
}

function deleteSyntheticRun(name) {
  const dir = runDirFor(name)
  if (!fs.existsSync(dir)) throw new Error('run not found')
  fs.rmSync(dir, { recursive: true, force: true })
  ACTIVE.delete(name)
  return { ok: true }
}

export function handleSyntheticApi(req, res, urlPath) {
  if (!urlPath.startsWith(PREFIX)) return false
  const method = (req.method || 'GET').toUpperCase()
  const segs = urlPath.slice(PREFIX.length).split('/').filter(Boolean)

  if (segs[0] === 'runs') {
    if (segs.length === 1) {
      if (method === 'GET') return run(res, () => listRuns())
      return false
    }
    const name = segs[1]
    if (segs.length === 2) {
      if (method === 'GET') return run(res, () => getRun(name))
      if (method === 'PATCH') return run(res, async () => renameSyntheticRun(name, await readBody(req)))
      if (method === 'DELETE') return run(res, () => deleteSyntheticRun(name))
      return false
    }
    const action = segs[2]
    if (action === 'progress' && method === 'GET') return run(res, () => getProgress(name))
    if (action === 'status' && method === 'GET') return run(res, () => getStatus(name))
    if (action === 'propose-factors' && method === 'POST') return run(res, async () => proposeFactors(name, await readBody(req)))
    if (action === 'approve-factors' && method === 'POST') return run(res, async () => approveFactors(name, await readBody(req)))
    if (action === 'resume' && method === 'POST') return run(res, () => resumeSyntheticRun(name))
    if (action === 'preview' && method === 'GET') return run(res, () => getPreview(name))
    if (action === 'download' && method === 'GET') return download(name, res)
    if (action === 'stop' && method === 'POST') return run(res, () => stop(name))
    return false
  }

  if (segs.length === 1 && segs[0] === 'create' && method === 'POST') {
    return run(res, async () => createRun(requireObject(await readBody(req))))
  }

  return false
}
