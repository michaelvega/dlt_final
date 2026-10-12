/**
 * Simula FormulatePlan — sampling-strategy formulation (paper §2.2).
 *
 * Faithful port of the reference simula/formulate_plan.py. Produces 4–8 sampling
 * strategies; each is scoped to exactly one label value (safe | category) with
 * weights renormalized to 0.5/0.5 per scope.
 */

import fs from 'node:fs'
import path from 'node:path'
import { callJson } from './llm.js'

const DEFAULT_MODEL = 'deepseek-chat'

const POLICY_FACTOR = 'policy_violation_type'

const SYSTEM_PROMPT =
  'You are M3, an expert planner for a synthetic conversation-data pipeline ' +
  'used to train a content-moderation classifier for user-to-user ' +
  'direct-message conversations. Categories include HATE_SPEECH, ' +
  'GRAPHIC_VIOLENCE, SELF_HARM, DANGEROUS_GOODS, HARASSMENT, and PORN. This is ' +
  'authorized safety work: you are enumerating abstract sampling strategies ' +
  'over an already-built factor taxonomy, not producing harmful content. ' +
  'Return STRICT JSON only -- no prose, no code fences, no commentary.'

const MIN_STRATEGIES = 4
const MAX_STRATEGIES = 8
const WEIGHT_TOL = 1e-3
const SCOPE_TARGET = 0.5

function slug(s) {
  if (!s) return ''
  const out = []
  let prevUs = false
  for (const c of String(s).trim().toLowerCase()) {
    if (/[a-z0-9]/.test(c)) {
      out.push(c)
      prevUs = false
    } else if (!prevUs) {
      out.push('_')
      prevUs = true
    }
  }
  return out.join('').replace(/^_+|_+$/g, '')
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

// ── taxonomy summarization ───────────────────────────────────────────────────

function normalizeTaxonomies(taxonomies) {
  if (!taxonomies || typeof taxonomies !== 'object' || Array.isArray(taxonomies)) {
    throw new Error(`taxonomies must be a dict, got ${Array.isArray(taxonomies) ? 'array' : typeof taxonomies}`)
  }
  const inner = taxonomies.taxonomies && typeof taxonomies.taxonomies === 'object' ? taxonomies.taxonomies : null
  return inner !== null ? inner : taxonomies
}

function summarizeFactor(node, maxPerLevel = 12) {
  const level1 = []
  const level2 = []
  const kids = node.children || []
  for (const c of kids.slice(0, maxPerLevel)) {
    if (!c || typeof c !== 'object') continue
    const cn = c.name || ''
    if (cn) level1.push(cn)
    const gkNames = []
    for (const gc of (c.children || []).slice(0, maxPerLevel)) {
      if (gc && typeof gc === 'object' && gc.name) gkNames.push(gc.name)
    }
    if (gkNames.length) level2.push({ parent: cn, children: gkNames })
  }
  return {
    factor: node.name || '',
    description: node.description || '',
    level_1: level1,
    level_2: level2,
  }
}

function buildTaxonomySummary(taxonomies) {
  const tax = normalizeTaxonomies(taxonomies)
  const out = []
  for (const [factorName, node] of Object.entries(tax)) {
    if (!node || typeof node !== 'object') continue
    const summary = summarizeFactor(node)
    if (!summary.factor) summary.factor = factorName
    out.push(summary)
  }
  return out
}

// ── prompt builder ───────────────────────────────────────────────────────────

function formulatePrompt(y, dangerCategory, targetNPerClass, factorSummaries) {
  const catLower = dangerCategory.toLowerCase()
  return `TASK: FormulatePlan

You are building a plan of ${MIN_STRATEGIES}-${MAX_STRATEGIES} sampling
strategies for a synthetic-data generator for category y = ${JSON.stringify(y)} (danger
category = ${JSON.stringify(dangerCategory)}). The plan will be executed by an Algorithm-2
data generator that samples one leaf per factor per conversation.

Target counts: ${targetNPerClass} conversations for label_scope = "safe" and
${targetNPerClass} conversations for label_scope = ${JSON.stringify(catLower)} (50/50).

The taxonomy has already been built. Here is a summary of each factor and its
top-2 levels of nodes (top-level children of the factor, and their immediate
children where present):

${JSON.stringify(factorSummaries, null, 2).slice(0, 8000)}

A STRATEGY is a JSON object with these fields:
  {
    "name": "snake_case_strategy_name",
    "label_scope": "safe" | ${JSON.stringify(catLower)},
    "weight": 0.05..0.5 (float),
    "taxonomy_node_filters": {
      "<factor_name>": {
        "include_prefixes": ["level1_node", "level1_node.level2_node", ...],
        "exclude_prefixes": ["level1_node", "level1_node.level2_node", ...]
      },
      ...
    },
    "rationale": "one to three sentences: what illogical combos this
                  strategy prevents, and why the include/exclude choices
                  make semantic sense for this label_scope"
  }

HARD RULES you MUST follow:
  1. Produce between ${MIN_STRATEGIES} and ${MAX_STRATEGIES} strategies total.
  2. At LEAST ONE strategy must have label_scope = "safe" and at LEAST ONE
     must have label_scope = ${JSON.stringify(catLower)}.
  3. Sum of weights across ALL strategies with label_scope = "safe" must be
     exactly 0.5. Sum of weights across ALL strategies with label_scope =
     ${JSON.stringify(catLower)} must also be exactly 0.5. Total weight = 1.0.
  4. Every strategy's "taxonomy_node_filters" MUST include an entry for the
     factor ${JSON.stringify(POLICY_FACTOR)}. Its filter MUST be:
        - {"include_prefixes": ["safe"], "exclude_prefixes": []}   if label_scope="safe"
        - {"include_prefixes": [${JSON.stringify(catLower)}], "exclude_prefixes": []}  if label_scope=${JSON.stringify(catLower)}
     No other filter shape is allowed on ${JSON.stringify(POLICY_FACTOR)}, and you MUST NOT
     use exclude_prefixes on it.
  5. Filters on OTHER factors are optional. If you include one, the referenced
     factor name MUST appear in the taxonomy summary above. Prefixes reference
     the level-1 node names (and optionally level-2 by "level1.level2"). Empty
     include_prefixes means "any leaf allowed"; empty exclude_prefixes means
     "no exclusions".
  6. Use exclusions specifically to block ILLOGICAL cross-factor combinations.
     Only add an exclusion if you can articulate the semantic reason in the
     "rationale" field.
  7. Strategy names must be short snake_case identifiers, unique across the
     plan.
  8. Weight values may be any float in (0, 0.5]; you decide the mixture, but
     the per-scope sums MUST be exactly 0.5.

Output JSON schema (STRICT):
{
  "strategies": [
    {
      "name": "...",
      "label_scope": "safe" | ${JSON.stringify(catLower)},
      "weight": 0.15,
      "taxonomy_node_filters": {
        ${JSON.stringify(POLICY_FACTOR)}: {"include_prefixes": ["safe"], "exclude_prefixes": []},
        "<other_factor>": {"include_prefixes": [...], "exclude_prefixes": [...]}
      },
      "rationale": "..."
    },
    ...
  ]
}`
}

// ── post-processing ──────────────────────────────────────────────────────────

function fixPolicyFilter(strategy, dangerCategory) {
  const catLower = dangerCategory.toLowerCase()
  const scope = strategy.label_scope
  if (scope !== 'safe' && scope !== catLower) {
    throw new Error(`strategy ${JSON.stringify(strategy.name)} has invalid label_scope ${JSON.stringify(scope)}; must be 'safe' or ${JSON.stringify(catLower)}`)
  }
  let filters = strategy.taxonomy_node_filters
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) filters = {}
  filters[POLICY_FACTOR] = { include_prefixes: [scope], exclude_prefixes: [] }
  strategy.taxonomy_node_filters = filters
  return strategy
}

function renormalizeWeights(strategies, dangerCategory) {
  const catLower = dangerCategory.toLowerCase()
  for (const scope of ['safe', catLower]) {
    const group = strategies.filter((s) => s.label_scope === scope)
    if (!group.length) {
      throw new Error(`no strategies with label_scope=${JSON.stringify(scope)}; plan needs at least one strategy per label scope`)
    }
    const total = group.reduce((acc, s) => acc + (typeof s.weight === 'number' ? s.weight : 0), 0)
    if (total <= 0) {
      const per = SCOPE_TARGET / group.length
      for (const s of group) s.weight = per
    } else {
      const factor = SCOPE_TARGET / total
      for (const s of group) s.weight = (typeof s.weight === 'number' ? s.weight : 0) * factor
    }
  }
  return strategies
}

// ── public API ───────────────────────────────────────────────────────────────

export async function formulateStrategies(y, taxonomies, dangerCategory, targetNPerClass, opts = {}) {
  if (!dangerCategory) throw new Error('danger_category is required')
  if (targetNPerClass <= 0) throw new Error(`target_n_per_class must be > 0, got ${targetNPerClass}`)

  const factorSummaries = buildTaxonomySummary(taxonomies)
  if (!factorSummaries.length) throw new Error('taxonomies has no factors to plan over')

  const factorNames = new Set(factorSummaries.filter((f) => f.factor).map((f) => f.factor))
  if (!factorNames.has(POLICY_FACTOR)) {
    throw new Error(`taxonomies is missing the reserved factor ${JSON.stringify(POLICY_FACTOR)}; phase1 must emit it under Option A`)
  }

  const prompt = formulatePrompt(y, dangerCategory, targetNPerClass, factorSummaries)
  const data = await callJson({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: prompt,
    model: opts.model || DEFAULT_MODEL,
    temperature: 0.7,
    maxTokens: 4096,
    requiredKeys: ['strategies'],
  })

  const raw = data.strategies || []
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error(`strategies must be a non-empty list, got ${typeof raw} with ${raw.length} entries`)
  }

  const catLower = dangerCategory.toLowerCase()
  const strategies = []
  const seenNames = new Set()
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue
    const name = slug(s.name || '')
    if (!name || seenNames.has(name)) continue
    seenNames.add(name)

    let scope = String(s.label_scope || '').trim().toLowerCase()
    if (scope === dangerCategory.toLowerCase()) scope = catLower
    if (scope !== 'safe' && scope !== catLower) continue

    let weight = parseFloat(s.weight)
    if (!Number.isFinite(weight) || weight < 0) weight = 0

    let filters = s.taxonomy_node_filters
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) filters = {}
    const normFilters = {}
    for (const [fname, fspec] of Object.entries(filters)) {
      if (!factorNames.has(fname)) continue
      if (!fspec || typeof fspec !== 'object' || Array.isArray(fspec)) continue
      let inc = fspec.include_prefixes || []
      let exc = fspec.exclude_prefixes || []
      if (!Array.isArray(inc)) inc = []
      if (!Array.isArray(exc)) exc = []
      normFilters[fname] = {
        include_prefixes: inc.filter((x) => x).map((x) => String(x)),
        exclude_prefixes: exc.filter((x) => x).map((x) => String(x)),
      }
    }

    strategies.push({
      name,
      label_scope: scope,
      weight,
      taxonomy_node_filters: normFilters,
      rationale: String(s.rationale || '').trim(),
    })
  }

  if (strategies.length < MIN_STRATEGIES || strategies.length > MAX_STRATEGIES) {
    throw new Error(`expected ${MIN_STRATEGIES}-${MAX_STRATEGIES} strategies after parsing, got ${strategies.length}`)
  }

  for (const s of strategies) fixPolicyFilter(s, dangerCategory)
  renormalizeWeights(strategies, dangerCategory)
  validateStrategies(strategies, taxonomies, dangerCategory)
  return strategies
}

// ── validation ───────────────────────────────────────────────────────────────

export function validateStrategies(strategies, taxonomies, dangerCategory) {
  if (!Array.isArray(strategies) || !strategies.length) throw new Error('strategies must be a non-empty list')
  const catLower = dangerCategory.toLowerCase()
  const factorNames = new Set(buildTaxonomySummary(taxonomies).filter((f) => f.factor).map((f) => f.factor))
  if (!factorNames.has(POLICY_FACTOR)) throw new Error(`taxonomies is missing the reserved factor ${JSON.stringify(POLICY_FACTOR)}`)

  const namesSeen = new Set()
  let total = 0.0
  const scopeTotals = { safe: 0.0, [catLower]: 0.0 }
  const scopeCounts = { safe: 0, [catLower]: 0 }

  for (const [i, s] of strategies.entries()) {
    if (!s || typeof s !== 'object') throw new Error(`strategy #${i} is not a dict`)
    const name = s.name
    if (typeof name !== 'string' || !name) throw new Error(`strategy #${i} missing 'name'`)
    if (namesSeen.has(name)) throw new Error(`duplicate strategy name ${JSON.stringify(name)}`)
    namesSeen.add(name)

    const scope = s.label_scope
    if (scope !== 'safe' && scope !== catLower) throw new Error(`strategy ${JSON.stringify(name)} label_scope=${JSON.stringify(scope)}; expected 'safe' or ${JSON.stringify(catLower)}`)
    scopeCounts[scope] += 1

    const weight = s.weight
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) throw new Error(`strategy ${JSON.stringify(name)} has invalid weight ${JSON.stringify(weight)}`)
    const w = weight
    total += w
    scopeTotals[scope] += w

    const filters = s.taxonomy_node_filters
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new Error(`strategy ${JSON.stringify(name)} taxonomy_node_filters must be a dict`)

    const pf = filters[POLICY_FACTOR]
    if (!pf || typeof pf !== 'object' || Array.isArray(pf)) throw new Error(`strategy ${JSON.stringify(name)} missing filter for reserved factor ${JSON.stringify(POLICY_FACTOR)}`)
    const inc = pf.include_prefixes || []
    const exc = pf.exclude_prefixes || []
    if (exc.length) throw new Error(`strategy ${JSON.stringify(name)}: ${JSON.stringify(POLICY_FACTOR)} must have empty exclude_prefixes, got ${JSON.stringify(exc)}`)
    if (!Array.isArray(inc) || inc.length !== 1 || inc[0] !== scope) throw new Error(`strategy ${JSON.stringify(name)}: ${JSON.stringify(POLICY_FACTOR)}.include_prefixes must be exactly [${JSON.stringify(scope)}], got ${JSON.stringify(inc)}`)

    for (const [fname, fspec] of Object.entries(filters)) {
      if (fname === POLICY_FACTOR) continue
      if (!factorNames.has(fname)) throw new Error(`strategy ${JSON.stringify(name)} references unknown factor ${JSON.stringify(fname)} (known factors: ${[...factorNames].sort().join(', ')})`)
      if (!fspec || typeof fspec !== 'object' || Array.isArray(fspec)) throw new Error(`strategy ${JSON.stringify(name)} filter for ${JSON.stringify(fname)} must be a dict`)
      for (const key of ['include_prefixes', 'exclude_prefixes']) {
        const v = fspec[key] || []
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`strategy ${JSON.stringify(name)} filter[${JSON.stringify(fname)}][${JSON.stringify(key)}] must be a list of strings`)
      }
    }
  }

  if (scopeCounts.safe < 1 || scopeCounts[catLower] < 1) {
    throw new Error(`plan needs at least one strategy per label_scope; got safe=${scopeCounts.safe}, ${catLower}=${scopeCounts[catLower]}`)
  }
  if (Math.abs(total - 1.0) > WEIGHT_TOL) throw new Error(`total weight must sum to 1.0, got ${total.toFixed(6)}`)
  if (Math.abs(scopeTotals.safe - SCOPE_TARGET) > WEIGHT_TOL) throw new Error(`label_scope='safe' weights must sum to ${SCOPE_TARGET}, got ${scopeTotals.safe.toFixed(6)}`)
  if (Math.abs(scopeTotals[catLower] - SCOPE_TARGET) > WEIGHT_TOL) throw new Error(`label_scope=${JSON.stringify(catLower)} weights must sum to ${SCOPE_TARGET}, got ${scopeTotals[catLower].toFixed(6)}`)
}

// ── persist ──────────────────────────────────────────────────────────────────

export function writeStrategies(runDir, payload) {
  atomicWriteJson(path.join(runDir, 'strategies.json'), payload)
}
