/**
 * Shared constants for the v2 (dataset-learning-v2) vs RRSI head-to-head.
 *
 * Everything here is inert: no LLM calls, no file writes. Paths may be
 * overridden with H2H_* environment variables (see README.md).
 */

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '../..')

/** 101-row Scale AI ResearchRubrics CSV (prompt,rubrics,domain,sample_id). */
export const CSV_PATH = resolve(
  process.env.H2H_CSV_PATH || resolve(REPO_ROOT, 'experiments/dock-only/data/research-rubrics.csv')
)

/** All run artifacts live here. */
export const OUT_DIR = resolve(process.env.H2H_OUT_DIR || '/tmp/procept-h2h')
export const SUMMARY_PATH = resolve(OUT_DIR, 'summary.json')
export const LOG_PATH = resolve(OUT_DIR, 'run.log')
export const RRSI_META_PATH = resolve(OUT_DIR, 'rrsi-run-meta.json')

/**
 * The v2 arm gets its own fresh SQLite file. `db.js` reads DL_DB_PATH at import
 * time, so run.js sets process.env.DL_DB_PATH before importing it.
 */
export const V2_DB_PATH = resolve(process.env.H2H_V2_DB || '/tmp/procept-h2h-v2.db')
export const V2_CHECK_DB_PATH = resolve(
  process.env.H2H_V2_CHECK_DB || '/tmp/procept-h2h-v2-check.db'
)
export const V2_PROJECT_ID = 'h2h-v2'

/** RRSI engine location and the isolated run directory it writes. */
export const RRSI_ENGINE_PATH = resolve(
  process.env.H2H_RRSI_ENGINE ||
    '/Users/silibama/Documents/dreambox/retrodict-browser/src/rrsi/engine.js'
)
export const RRSI_RUNS_DIR = resolve(
  process.env.H2H_RRSI_RUNS_DIR || resolve(dirname(RRSI_ENGINE_PATH), 'runs')
)
export const RRSI_RUN_NAME = process.env.H2H_RRSI_RUN_NAME || 'h2h-rrsi'
export const RRSI_RUN_DIR = resolve(RRSI_RUNS_DIR, RRSI_RUN_NAME)
export const RRSI_FRONTIER_PATH = resolve(RRSI_RUN_DIR, 'frontier.json')
export const RRSI_HISTORY_PATH = resolve(RRSI_RUN_DIR, 'history.jsonl')

/**
 * The one holdout both arms must evaluate. These are 0-based indices among the
 * CSV data rows (after the header), matching dataset_row.source_index in v2.
 */
export const EXPECTED_HOLDOUT_SOURCE_INDICES = Object.freeze([
  2, 11, 17, 21, 24, 37, 42, 44, 45, 48, 56, 67, 73, 75, 76, 84, 89, 93, 97, 98,
])

export const DATASET_ROW_COUNT = 101
export const HOLDOUT_PCT = 0.2

/** Experiment shape. */
export const EPOCHS = 5
export const RRSI_T = 5
export const RRSI_K = 1
export const RRSI_BETA0 = 0.2
export const RRSI_BETA1 = 10.0

/** The paid run sets LLM_MODEL=google/gemini-2.5-flash-lite. */
export const DEFAULT_LLM_MAX_TOKENS = 32768

/** Same student prompt / output format as experiments/dock-only/run.js. */
export const V2_SYSTEM_PROMPT =
  'Domain: {{domain}}. {{taxonomy}}, solve this problem with the taxonomy of relevant rules: {{prompt}}.'

export const V2_OUTPUT_FORMAT = {
  answer: 'a complete, detailed answer addressing every part of the prompt',
  cited_rules: 'list of taxonomy rule numbers you used (e.g. [1,2])',
  explanation: 'a brief explanation of the answer (for a human reader)',
}

export const V2_PROJECT_CONFIG = Object.freeze({
  id: V2_PROJECT_ID,
  title: V2_PROJECT_ID,
  description: 'Head-to-head v2 arm: dock-only ResearchRubrics, no sample answers.',
  system_prompt: V2_SYSTEM_PROMPT,
  output_format: V2_OUTPUT_FORMAT,
  golden_column: null,
  sample_answer_column: null, // no sample answers
  rubric_mode: 'per_row',
  rubric_column: 'rubrics',
  open_ended: 1,
  holdout_pct: HOLDOUT_PCT,
  edit_budget: 3,
  max_new_meta: 2,
  max_edits_meta: 3,
  min_citations: 5,
})
