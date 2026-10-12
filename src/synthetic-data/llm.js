/**
 * Shared JSON-forced LLM helper for the synthetic-data pipeline.
 *
 * Replaces the reference app's internal LLM gateway (JWT-auth) call_text.
 * Routes through the shared OpenAI-compatible client at
 * ../dataset-learning-v2/llm.js (OpenRouter).
 */

import { chatCompletion } from '../dataset-learning-v2/llm.js'

const DEFAULT_MODEL = 'qwen/qwen3.8-flash'

/** Single raw-text chat call. Returns the response content string. */
export async function callText({ system, user, model = DEFAULT_MODEL, temperature, maxTokens = 4096, timeoutMs = 120000 }) {
  const resp = await chatCompletion(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { model, temperature, maxTokens, timeoutMs },
  )
  return resp.content || ''
}

/**
 * Walk a string, tracking {}/[] depth, and return the first fully-balanced
 * top-level JSON object or array. Ignores braces inside strings (with
 * backslash escapes) so a "reason": "discussion of {topic}" field can't
 * truncate the extraction. Ported from simula/phase1_taxonomy.py.
 */
export function extractBalancedJson(raw) {
  if (!raw) throw new Error('empty response')
  let s = raw.trim()
  if (s.startsWith('```')) {
    const nl = s.indexOf('\n')
    if (nl !== -1) s = s.slice(nl + 1)
    if (s.trimEnd().endsWith('```')) s = s.trimEnd().slice(0, -3)
    s = s.trim()
  }
  let start = -1
  let openCh = ''
  let closeCh = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '{' || ch === '[') {
      start = i
      openCh = ch
      closeCh = ch === '{' ? '}' : ']'
      break
    }
  }
  if (start === -1) throw new Error('no JSON object/array found in response')

  let depth = 0
  let inStr = false
  let escape = false
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return s.slice(start, i + 1)
    }
  }
  throw new Error('unbalanced JSON in response')
}

/**
 * Single JSON-forced chat call with a REPAIR retry loop for malformed output
 * (up to `jsonRetries` tries; each retry appends the failed reply + a REPAIR
 * instruction). Mirrors simula's `_call_json`.
 *
 * @returns {object} parsed JSON object
 */
export async function callJson({
  systemPrompt,
  userPrompt,
  model = DEFAULT_MODEL,
  temperature,
  maxTokens = 4096,
  requiredKeys = [],
  jsonRetries = 3,
}) {
  let messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]
  let lastErr = null
  for (let attempt = 0; attempt < jsonRetries; attempt++) {
    let raw
    try {
      const resp = await chatCompletion(messages, {
        model,
        temperature,
        maxTokens,
        timeoutMs: 120000,
      })
      raw = resp.content
    } catch (e) {
      lastErr = e
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
      continue
    }
    if (raw == null) {
      lastErr = new Error('empty response')
      continue
    }
    try {
      const body = extractBalancedJson(raw)
      const parsed = JSON.parse(body)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`expected JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`)
      }
      const missing = requiredKeys.filter((k) => !(k in parsed))
      if (missing.length) throw new Error(`response missing required keys: ${missing.join(', ')}`)
      return parsed
    } catch (e) {
      lastErr = e
      messages = messages.concat([
        { role: 'assistant', content: raw },
        {
          role: 'user',
          content:
            `REPAIR THE JSON. Your last reply failed to parse: ${e.message}. ` +
            'Return ONLY valid JSON matching the schema above. ' +
            `Required top-level keys: ${requiredKeys.join(', ')}. No prose, no code fences.`,
        },
      ])
    }
  }
  throw new Error(`JSON parse failed after ${jsonRetries} attempts (last error: ${lastErr?.message || lastErr})`)
}
