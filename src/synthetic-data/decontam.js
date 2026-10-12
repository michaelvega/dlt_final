/**
 * Simula post-filter: 13-gram Jaccard >= 0.8 decontamination against seed sets.
 *
 * Faithful port of the reference simula/decontam.py (paper §3.2). Pure filter —
 * no LLM calls. Drops any generated row whose transcript has max Jaccard >=
 * threshold against any seed transcript or any earlier kept row.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// ── normalization ────────────────────────────────────────────────────────────

const TURN_PREFIX_RE = /^\s*user\s*[a-z0-9]\s*:\s*/gim
const NON_TEXT_RE = /\[\s*non[-\s]?text\s+message\s*\]/gi
const WS_RE = /\s+/g

/**
 * Strip turn prefixes and non-text markers, lowercase, collapse whitespace.
 * Applied before shingling so "User A:" / "User B:" / "[non-text message]"
 * can't dominate the 13-gram vocabulary and inflate Jaccard.
 */
export function normalizeTranscript(text) {
  if (text == null) return ''
  let s = String(text)
  if (!s) return ''
  s = s.replace(TURN_PREFIX_RE, ' ')
  s = s.replace(NON_TEXT_RE, ' ')
  s = s.toLowerCase()
  s = s.replace(WS_RE, ' ').trim()
  return s
}

// ── hashing ──────────────────────────────────────────────────────────────────

/** Stable 64-bit integer hash of a shingle string (blake2b, first 8 bytes). */
function hashShingle(shingle) {
  const digest = createHash('blake2b512').update(shingle, 'utf8').digest()
  return digest.subarray(0, 8).readBigUInt64BE(0)
}

// ── dedup index ──────────────────────────────────────────────────────────────

export class DedupIndex {
  constructor(ngram = 13, jaccardThreshold = 0.8) {
    if (ngram < 1) throw new Error(`ngram must be >= 1, got ${ngram}`)
    if (!(jaccardThreshold >= 0 && jaccardThreshold <= 1)) {
      throw new Error(`jaccard_threshold must be in [0, 1], got ${jaccardThreshold}`)
    }
    this.ngram = ngram
    this.jaccardThreshold = jaccardThreshold
    this.numHashes = 5
    this._entries = new Map() // source_id -> Set<shingle>
    this._buckets = new Map() // bucketHash -> Set<source_id>
  }

  get size() {
    return this._entries.size
  }

  // 13-word n-grams; char-shingle fallback for short text.
  _shingles(normalizedText) {
    if (!normalizedText) return new Set()
    const words = normalizedText.split(' ')
    const n = this.ngram
    if (words.length >= n) {
      const grams = new Set()
      for (let i = 0; i <= words.length - n; i++) grams.add(words.slice(i, i + n).join(' '))
      return grams
    }
    const s = normalizedText
    if (s.length < n) return new Set([s])
    const grams = new Set()
    for (let i = 0; i <= s.length - n; i++) grams.add(s.slice(i, i + n))
    return grams
  }

  // Bottom-k MinHash prefilter: the `numHashes` smallest hash values.
  _minhashBucket(shingles) {
    const hashed = [...shingles].map(hashShingle)
    if (hashed.length === 0) return new Set()
    hashed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const k = Math.min(this.numHashes, hashed.length)
    return new Set(hashed.slice(0, k))
  }

  _jaccard(a, b) {
    if (a.size === 0 && b.size === 0) return 0.0
    let inter = 0
    for (const x of a) if (b.has(x)) inter++
    const union = a.size + b.size - inter
    if (union === 0) return 0.0
    return inter / union
  }

  _candidateIds(buckets) {
    const cands = new Set()
    for (const b of buckets) {
      const hit = this._buckets.get(b)
      if (hit) for (const id of hit) cands.add(id)
    }
    return cands
  }

  _scan(shingles, buckets) {
    let bestJ = 0.0
    let bestId = null
    for (const cid of this._candidateIds(buckets)) {
      const other = this._entries.get(cid)
      if (other === undefined) continue
      const j = this._jaccard(shingles, other)
      if (j > bestJ) {
        bestJ = j
        bestId = cid
      }
    }
    return [bestJ, bestId]
  }

  _insert(sourceId, shingles, buckets) {
    this._entries.set(sourceId, shingles)
    for (const b of buckets) {
      let s = this._buckets.get(b)
      if (!s) {
        s = new Set()
        this._buckets.set(b, s)
      }
      s.add(sourceId)
    }
  }

  /** Register a transcript unconditionally under `sourceId`. */
  add(text, sourceId) {
    if (!sourceId) throw new Error('source_id must be non-empty')
    const shingles = this._shingles(normalizeTranscript(text))
    const buckets = this._minhashBucket(shingles)
    this._insert(sourceId, shingles, buckets)
  }

  /** Read-only duplicate check. Returns [isDup, maxJaccard, matchedId]. */
  isDuplicate(text) {
    const shingles = this._shingles(normalizeTranscript(text))
    const buckets = this._minhashBucket(shingles)
    const [bestJ, bestId] = this._scan(shingles, buckets)
    const isDup = bestJ >= this.jaccardThreshold
    const matchedId = bestJ > 0.0 ? bestId : null
    return [isDup, bestJ, matchedId]
  }

  /** Atomically check-and-add. Returns [wasAdded, maxJaccard, matchedId]. */
  checkAndAdd(text, sourceId) {
    if (!sourceId) throw new Error('source_id must be non-empty')
    const shingles = this._shingles(normalizeTranscript(text))
    const buckets = this._minhashBucket(shingles)
    const [bestJ, bestId] = this._scan(shingles, buckets)
    if (bestJ >= this.jaccardThreshold) return [false, bestJ, bestId]
    this._insert(sourceId, shingles, buckets)
    return [true, bestJ, null]
  }
}

// ── minimal CSV (handles quotes + embedded newlines) ─────────────────────────

function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (c === '\r') {
      // ignore
    } else {
      field += c
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.length > 0 && !(r.length === 1 && r[0] === ''))
}

function stringifyCsv(header, rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v)
    if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return '"' + s.replace(/"/g, '""') + '"'
    }
    return s
  }
  const lines = [header.map(esc).join(',')]
  for (const r of rows) lines.push(header.map((h) => esc(r[h])).join(','))
  return lines.join('\n') + '\n'
}

// ── batch decontamination ────────────────────────────────────────────────────

const TRANSCRIPT_COLUMN_CANDIDATES = ['conversation_transcript', 'transcript', 'conversation', 'text']

function resolveTranscriptColumn(header) {
  if (!header) throw new Error('CSV has no header row')
  for (const c of TRANSCRIPT_COLUMN_CANDIDATES) if (header.includes(c)) return c
  throw new Error(`CSV has no transcript column; expected one of ${TRANSCRIPT_COLUMN_CANDIDATES.join(', ')}, got ${header.join(', ')}`)
}

function rowId(row, fallbackIdx) {
  for (const k of ['row_id', 'id', 'uid']) {
    const v = row[k]
    if (v != null && String(v).trim()) return String(v)
  }
  return String(fallbackIdx)
}

function seedId(seedPath, rowIdx, row) {
  const base = path.basename(seedPath)
  for (const k of ['row_id', 'id', 'uid']) {
    const v = row[k]
    if (v != null && String(v).trim()) return `${base}#${v}`
  }
  return `${base}#${rowIdx}`
}

function loadSeeds(index, seedPaths) {
  let loaded = 0
  const warnings = []
  for (const p of seedPaths) {
    if (!fs.existsSync(p)) {
      const msg = `seed path missing, skipping: ${p}`
      warnings.push(msg)
      continue
    }
    try {
      const text = fs.readFileSync(p, 'utf8')
      const rows = parseCsv(text)
      if (rows.length === 0) continue
      const header = rows[0]
      let col
      try {
        col = resolveTranscriptColumn(header)
      } catch (exc) {
        const msg = `seed ${p}: ${exc.message}`
        warnings.push(msg)
        continue
      }
      for (let i = 1; i < rows.length; i++) {
        const row = {}
        header.forEach((h, j) => (row[h] = rows[i][j]))
        const raw = row[col]
        if (raw == null || !String(raw).trim()) continue
        const sid = seedId(p, i - 1, row)
        index.add(raw, sid)
        loaded++
      }
    } catch (exc) {
      warnings.push(`seed ${p}: ${exc.message}`)
    }
  }
  return [loaded, warnings]
}

export function runDecontamination(csvPath, seedPaths, opts = {}) {
  const ngram = opts.ngram ?? 13
  const jaccard = opts.jaccard ?? 0.8
  const outputLogPath = opts.outputLogPath ?? `${csvPath}.decontamination_log.jsonl`
  const outputCsvPath = opts.outputCsvPath ?? null

  if (!fs.existsSync(csvPath)) throw new Error(`file not found: ${csvPath}`)

  const index = new DedupIndex(ngram, jaccard)
  const [seedsLoaded, warnings] = loadSeeds(index, seedPaths)

  const logDir = path.dirname(outputLogPath)
  fs.mkdirSync(logDir, { recursive: true })

  const text = fs.readFileSync(csvPath, 'utf8')
  const rows = parseCsv(text)
  if (rows.length === 0) throw new Error(`${csvPath} has no header row`)
  const header = rows[0]
  const col = resolveTranscriptColumn(header)

  let totalInput = 0
  let totalKept = 0
  let totalDropped = 0
  const keptRows = []
  const logLines = []

  for (let i = 1; i < rows.length; i++) {
    const row = {}
    header.forEach((h, j) => (row[h] = rows[i][j]))
    totalInput++
    const transcript = row[col]
    const rid = rowId(row, i - 1)
    if (transcript == null || !String(transcript).trim()) {
      totalDropped++
      logLines.push(JSON.stringify({ row_id: rid, max_jaccard: 0.0, matched_seed_id: null, reason: 'empty_transcript' }))
      continue
    }
    const genSourceId = `__gen__#${rid}`
    const [wasAdded, bestJ, matched] = index.checkAndAdd(transcript, genSourceId)
    if (wasAdded) {
      keptRows.push(row)
      totalKept++
    } else {
      totalDropped++
      logLines.push(JSON.stringify({ row_id: rid, max_jaccard: bestJ, matched_seed_id: matched }))
    }
  }

  const out = stringifyCsv(header, keptRows)
  if (outputCsvPath) {
    fs.mkdirSync(path.dirname(outputCsvPath), { recursive: true })
    fs.writeFileSync(outputCsvPath, out, 'utf8')
  } else {
    const bak = `${csvPath}.bak`
    if (fs.existsSync(bak)) {
      const rotated = `${csvPath}.bak.prev`
      try {
        if (fs.existsSync(rotated)) fs.unlinkSync(rotated)
        fs.renameSync(bak, rotated)
      } catch {}
    }
    fs.copyFileSync(csvPath, bak)
    fs.writeFileSync(csvPath, out, 'utf8')
  }
  if (logLines.length > 0) fs.appendFileSync(outputLogPath, logLines.join('\n') + '\n', 'utf8')

  return { totalInput, totalKept, totalDropped, seedsLoaded, warnings }
}
