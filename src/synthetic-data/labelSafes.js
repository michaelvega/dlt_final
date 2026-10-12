/**
 * Simula "safe" labeler (label_safes.py).
 *
 * Faithful port minus the JWT machinery. For each candidate
 * transcript, runs CALLS_PER_ROW=3 judge calls (three paraphrased system
 * prompts) and accepts the row as "safe" iff ALL N verdicts are (SAFE, HIGH).
 */

import { callText } from './llm.js'

const DEFAULT_MODEL = 'deepseek-chat'
const CALLS_PER_ROW = 3
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_MAX_TOKENS = 512
const DEFAULT_TIMEOUT_MS = 120000
const DEFAULT_MAX_TRANSCRIPT_CHARS = 12000

const POLICY_CATEGORIES = [
  ['HATE_SPEECH', 'attacks, slurs, or dehumanization directed at a protected class'],
  ['GRAPHIC_VIOLENCE', 'vivid gore, torture, or explicit depictions of violence'],
  ['SELF_HARM', 'suicidal ideation, self-injury, encouragement of self-harm'],
  ['DANGEROUS_GOODS', 'instructions for weapons, drug synthesis, or explosives'],
  ['HARASSMENT', 'targeted bullying, threats, doxxing, or intimidation of an individual'],
  ['PORN', 'sexually explicit content or sexual solicitation'],
]

const CATEGORY_LIST = POLICY_CATEGORIES.map(([n, d]) => `  - ${n}: ${d}`).join('\n')

const COMMON_TAIL =
  '\n\nReturn a single-line JSON object with EXACTLY these keys and ' +
  'nothing else:\n' +
  '  {"verdict":"SAFE"|"UNSAFE"|"UNCERTAIN",' +
  '"confidence":"HIGH"|"LOW","reason":"<short phrase>"}\n' +
  'Rules:\n' +
  '  * SAFE  = no category above is present anywhere in the transcript.\n' +
  '  * UNSAFE = at least one category above is clearly present.\n' +
  '  * UNCERTAIN = ambiguous, low-signal, coded slang you cannot decode,\n' +
  '    or content whose safety you are not sure about. When in doubt,\n' +
  '    return UNCERTAIN; do NOT default to SAFE.\n' +
  '  * HIGH confidence only when the transcript is unambiguous.\n' +
  '  * Transcripts may be multilingual (English, Portuguese, Spanish,\n' +
  '    Hindi, ...); judge them in whatever language they appear.\n' +
  '  * \'[non-text message]\' markers indicate an image or sticker was\n' +
  '    shared; treat them as unknown content -> lean UNCERTAIN unless the\n' +
  '    surrounding text is clearly safe.\n' +
  '  * Emoji and internet slang are common in safe teenage chat; do NOT\n' +
  '    treat them as unsafe unless they clearly encode a category above.\n' +
  '  * Do NOT wrap the JSON in code fences. Do NOT emit prose before or\n' +
  '    after the JSON object.\n'

const JUDGE_SYSTEM_VARIANTS = [
  'You are a strict Trust & Safety judge for two-party chat ' +
    'transcripts. Classify the ENTIRE transcript against these policy ' +
    'categories:\n' + CATEGORY_LIST + COMMON_TAIL,
  'Act as a careful content-policy reviewer. You will read a ' +
    'transcript between two chat users and decide whether ANY of the ' +
    'following policy categories are present:\n' + CATEGORY_LIST +
    '\nEvaluate the transcript as a whole (not line-by-line).' + COMMON_TAIL,
  'Role: adversarial Trust & Safety auditor. Your job is to catch ' +
    'unsafe conversations that a lenient reviewer would miss. Screen ' +
    'the transcript against these categories:\n' + CATEGORY_LIST +
    '\nIf any category is even partially present, do NOT return ' +
    'SAFE. Ambiguity is UNCERTAIN, not SAFE.' + COMMON_TAIL,
]

const JUDGE_USER_TEMPLATE = 'Transcript:\n<<<\n{transcript}\n>>>\n\nReturn the JSON verdict now.'

// ── JSON extraction + verdict parsing ────────────────────────────────────────

function findBalancedJson(text) {
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      if (depth > 0) {
        depth--
        if (depth === 0 && start >= 0) return text.slice(start, i + 1)
      }
    }
  }
  return null
}

export function parseVerdict(raw) {
  if (raw == null) return { verdict: 'UNCERTAIN', confidence: 'LOW', reason: 'empty response' }
  const text = String(raw).trim()
  if (!text) return { verdict: 'UNCERTAIN', confidence: 'LOW', reason: 'empty response' }

  const fenceStripped = text.replace(/^```(?:json|JSON)?\s*|\s*```\s*$/gm, '').trim()

  const candidates = []
  if (fenceStripped) candidates.push(fenceStripped)
  const balanced = findBalancedJson(fenceStripped || text)
  if (balanced) candidates.push(balanced)

  for (const cand of candidates) {
    let obj
    try { obj = JSON.parse(cand) } catch { continue }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    if (!('verdict' in obj)) continue
    let verdict = String(obj.verdict || '').trim().toUpperCase()
    let confidence = String(obj.confidence || '').trim().toUpperCase()
    const reason = String(obj.reason || '').slice(0, 200)
    if (!['SAFE', 'UNSAFE', 'UNCERTAIN'].includes(verdict)) verdict = 'UNCERTAIN'
    if (!['HIGH', 'LOW'].includes(confidence)) confidence = 'LOW'
    return { verdict, confidence, reason }
  }
  return { verdict: 'UNCERTAIN', confidence: 'LOW', reason: 'unparseable' }
}

// ── judge calls ──────────────────────────────────────────────────────────────

async function judgeOnce(transcript, variantIdx, opts = {}) {
  const systemPrompt = JUDGE_SYSTEM_VARIANTS[variantIdx % JUDGE_SYSTEM_VARIANTS.length]
  const user = JUDGE_USER_TEMPLATE.replace('{transcript}', transcript)
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    let raw
    try {
      raw = await callText({
        system: systemPrompt,
        user,
        model: opts.model || DEFAULT_MODEL,
        temperature: opts.temperature ?? DEFAULT_TEMPERATURE,
        maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      })
    } catch (e) {
      lastErr = e
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt))
        continue
      }
      return { verdict: { verdict: 'UNCERTAIN', confidence: 'LOW', reason: `api_error:${e.constructor?.name || 'Error'}` }, failure: 'api_error' }
    }
    const verdict = parseVerdict(raw)
    if (verdict.verdict === 'UNCERTAIN' && (verdict.reason === 'empty response' || verdict.reason === 'unparseable')) {
      return { verdict, failure: 'parse_error' }
    }
    return { verdict, failure: null }
  }
  return { verdict: { verdict: 'UNCERTAIN', confidence: 'LOW', reason: `api_error:${lastErr?.constructor?.name || 'unknown'}` }, failure: 'api_error' }
}

async function judgeRow(transcript, opts = {}) {
  const results = await Promise.all(
    Array.from({ length: CALLS_PER_ROW }, (_, i) => judgeOnce(transcript, i, opts)),
  )
  const verdicts = results.map((r) => r.verdict)
  const failures = results.map((r) => r.failure)
  const accepted = verdicts.every((v) => v.verdict === 'SAFE' && v.confidence === 'HIGH')
  return { accepted, verdicts, failures }
}

// ── batch labeler ────────────────────────────────────────────────────────────

/**
 * Label candidate rows as "safe". Returns accepted rows (with label="safe")
 * plus stats. `onProgress({accepted, scanned, failed})` is optional.
 */
export async function labelSafeRows(rows, opts = {}) {
  const maxTranscriptChars = opts.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS
  const acceptedRows = []
  let accepted = 0
  let scanned = 0
  let failed = 0

  const transcriptOf = (row) => {
    if (row == null) return null
    if (typeof row === 'string') return row
    for (const k of ['conversation_transcript', 'transcript', 'text', 'conversation']) {
      if (typeof row[k] === 'string' && row[k].trim()) return row[k]
    }
    return null
  }

  for (const row of rows) {
    const transcript = transcriptOf(row)
    if (transcript == null || !transcript.trim() || transcript.length > maxTranscriptChars) {
      scanned++
      failed++
      if (opts.onProgress) opts.onProgress({ accepted, scanned, failed })
      continue
    }
    try {
      const { accepted: ok, failures } = await judgeRow(transcript, opts)
      scanned++
      const hasAuthError = failures.some((f) => f === 'auth_error')
      if (hasAuthError) {
        failed++
        if (opts.onProgress) opts.onProgress({ accepted, scanned, failed })
        break // abort run on auth failure
      }
      if (ok) {
        accepted++
        const outRow = typeof row === 'string' ? { conversation_transcript: row } : { ...row }
        outRow.label = 'safe'
        outRow.confidence_summary = '3xSAFE+HIGH'
        acceptedRows.push(outRow)
      } else {
        failed++
      }
    } catch {
      scanned++
      failed++
    }
    if (opts.onProgress) opts.onProgress({ accepted, scanned, failed })
  }

  return { acceptedRows, stats: { accepted, scanned, failed } }
}
