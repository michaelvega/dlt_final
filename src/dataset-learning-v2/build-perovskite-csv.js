/**
 * Build the perovskite RSI datasets from sft_data/*.jsonl.
 *
 * The code rubric needs only the INPUT (spacer SMILES, B, X): the checker grades
 * a generated structure without any reference structure, so the reference
 * POSCARs in train.jsonl are not used here.
 *
 *   data/perovskite-sft.csv    unique inputs from train + validation (RSI pool + holdout)
 *   data/perovskite-test.csv   inputs from test_prompts.jsonl, kept out of the run
 *                              as a final evaluation set
 *
 * Run: node src/dataset-learning-v2/build-perovskite-csv.js
 */

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const COLUMNS = ['id', 'smiles', 'B', 'X', 'formula', 'input_group', 'source']

function readJsonl(name) {
  return readFileSync(path.join(ROOT, 'sft_data', name), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

function formulaOf(row) {
  const prompt = row.messages?.[0]?.content ?? ''
  const m = prompt.match(/Spacer cation: \S+ \(([^,]+), charge/)
  return m ? m[1] : ''
}

function csvCell(value) {
  const s = String(value ?? '')
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

function toCsv(rows) {
  return [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n'
}

function uniqueInputs(rows, source, seen = new Set()) {
  const out = []
  for (const row of rows) {
    const key = `${row.smiles}|${row.B}|${row.X}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      id: `${source}-${row.input_group}-${row.B}${row.X}`,
      smiles: row.smiles,
      B: row.B,
      X: row.X,
      formula: formulaOf(row),
      input_group: row.input_group,
      source,
    })
  }
  return out
}

const seen = new Set()
const sft = [...uniqueInputs(readJsonl('train.jsonl'), 'train', seen), ...uniqueInputs(readJsonl('validation.jsonl'), 'validation', seen)]
const test = uniqueInputs(readJsonl('test_prompts.jsonl'), 'test')

writeFileSync(path.join(ROOT, 'data', 'perovskite-sft.csv'), toCsv(sft))
writeFileSync(path.join(ROOT, 'data', 'perovskite-test.csv'), toCsv(test))
console.log(`data/perovskite-sft.csv: ${sft.length} unique inputs`)
console.log(`data/perovskite-test.csv: ${test.length} inputs`)
