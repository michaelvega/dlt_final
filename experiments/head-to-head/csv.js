/**
 * Local RFC4180-ish CSV parsing for the head-to-head runner.
 *
 * The RRSI arm deliberately does not use `loadHoldout()` (which takes the first
 * N rows). It selects the same 20 rows as v2 by source index, using the same
 * dedup/blank-row rules as dataset-learning-v2's uploadCsv so that
 * `sourceIndex` means exactly what `dataset_row.source_index` means.
 */

import { EXPECTED_HOLDOUT_SOURCE_INDICES } from './config.js'

/**
 * Quoted fields, escaped quotes, embedded commas/newlines, CRLF, leading BOM.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch !== '\r') {
      field += ch
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

function stripBom(cell) {
  return cell.charCodeAt(0) === 0xfeff ? cell.slice(1) : cell
}

/**
 * Parse the dataset into `{header, rows}` where `rows[i].sourceIndex === i`
 * after the exact blank-row skip + fingerprint dedup used by uploadCsv.
 * @param {string} csvText
 * @returns {{header: string[], rows: Array<{sourceIndex: number, payload: Record<string, string>}>}}
 */
export function prepareDataset(csvText) {
  const table = parseCsv(String(csvText ?? ''))
  if (table.length === 0) throw new Error('CSV has no header row')

  const header = table[0].map((cell, index) => (index === 0 ? stripBom(cell) : cell).trim())
  const payloads = []
  const seen = new Set()

  for (const cells of table.slice(1)) {
    if (cells.every((cell) => cell === '')) continue
    const payload = {}
    header.forEach((column, index) => {
      payload[column] = cells[index] ?? ''
    })
    const fingerprint = JSON.stringify(payload)
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    payloads.push(payload)
  }

  return {
    header,
    rows: payloads.map((payload, sourceIndex) => ({ sourceIndex, payload })),
  }
}

/**
 * Load the shared holdout rows by source index, preserving the expected order.
 * Each row is shaped for RRSI's engine:
 *   {id, prompt, rubrics, domain, sourceIndex}
 * @param {string} csvText
 * @param {number[]} [indices]
 * @returns {Array<{id: string, prompt: string, rubrics: Array, domain: string, sourceIndex: number}>}
 */
export function loadHoldoutRows(csvText, indices = EXPECTED_HOLDOUT_SOURCE_INDICES) {
  const { header, rows } = prepareDataset(csvText)
  for (const column of ['prompt', 'rubrics', 'sample_id']) {
    if (!header.includes(column)) throw new Error(`CSV is missing required column "${column}"`)
  }

  return indices.map((sourceIndex) => {
    const entry = rows[sourceIndex]
    if (!entry) throw new Error(`CSV has no data row at source index ${sourceIndex}`)

    const payload = entry.payload
    let rubrics
    try {
      rubrics = JSON.parse(payload.rubrics || '[]')
    } catch (error) {
      throw new Error(`Row ${sourceIndex}: rubrics is not valid JSON (${error.message})`)
    }
    if (!Array.isArray(rubrics) || rubrics.length === 0) {
      throw new Error(`Row ${sourceIndex}: rubrics must be a non-empty JSON array`)
    }

    return {
      id: String(payload.sample_id || sourceIndex),
      prompt: String(payload.prompt ?? ''),
      rubrics,
      domain: String(payload.domain ?? ''),
      sourceIndex,
    }
  })
}

/**
 * Reproduce uploadCsv's deterministic holdout split so a config/split error is
 * caught before any paid call. Must stay byte-for-byte equivalent to engine.js.
 * @param {number} rowCount
 * @param {number} [holdoutPct]
 * @returns {number[]} source indices of the holdout, ascending
 */
export function simulateV2HoldoutIndices(rowCount, holdoutPct = 0.2) {
  const shuffled = shuffle(
    Array.from({ length: rowCount }, (_, index) => index),
    mulberry32(0x5eed)
  )
  const holdoutCount = Math.min(rowCount, Math.round(rowCount * holdoutPct))
  return shuffled.slice(0, holdoutCount).sort((a, b) => a - b)
}

/** Deterministic PRNG used by the v2 split. */
function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Fisher-Yates copy. */
function shuffle(items, rand) {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}
