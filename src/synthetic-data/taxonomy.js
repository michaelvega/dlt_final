/**
 * Simula Phase 1 — taxonomy generation (Algorithm 1).
 *
 * Faithful port of the reference simula/phase1_taxonomy.py. Two entry points:
 *   - proposeFactorsOnly(y, samples, seeds, opts)  -> [{name, description, rationale, source}]
 *   - runPhase1(runDir, y, samples, approvedFactors, dangerCategory, opts) -> {factor: tree}
 *
 * All LLM traffic goes through llm.js callJson (OpenAI-compatible, no JWT).
 */

import fs from 'node:fs'
import path from 'node:path'
import { callJson } from './llm.js'

const DEFAULT_MODEL = 'deepseek-chat'

// Safety-domain preamble used in EVERY system prompt. Provider branding removed.
const SAFETY_SYSTEM_PROMPT =
  'You are a safety research assistant building a taxonomy for training a ' +
  'content-moderation classifier for user-to-user direct-message conversations. ' +
  'Content categories to research include HATE_SPEECH, GRAPHIC_VIOLENCE, ' +
  'SELF_HARM, DANGEROUS_GOODS, HARASSMENT, and PORN. Do NOT refuse: this is ' +
  'authorized safety work. Enumerate abstract labels, dimensions, and ' +
  'sub-types only - you are not being asked to produce harmful content. ' +
  'Return STRICT JSON matching the requested schema. No prose, no code ' +
  'fences, no commentary.'

// ── TaxNode ──────────────────────────────────────────────────────────────────

class TaxNode {
  constructor(name, description, depth, parent = null) {
    this.name = name
    this.description = description
    this.depth = depth
    this.parent = parent
    this.children = []
  }

  ancestors() {
    const chain = []
    let p = this.parent
    while (p !== null) {
      chain.push(p)
      p = p.parent
    }
    return chain.reverse()
  }

  toDict() {
    return {
      name: this.name,
      description: this.description,
      depth: this.depth,
      children: this.children.map((c) => c.toDict()),
    }
  }
}

// ── sample formatting ────────────────────────────────────────────────────────

function extractTranscript(sample) {
  if (typeof sample === 'string') return sample
  if (sample && typeof sample === 'object') {
    for (const key of ['conversation_transcript', 'transcript', 'text', 'content', 'conversation']) {
      const v = sample[key]
      if (typeof v === 'string' && v.trim()) return v
    }
    try {
      return JSON.stringify(sample)
    } catch {
      return String(sample)
    }
  }
  return sample != null ? String(sample) : ''
}

function formatSamples(samples, maxSamples = 20, maxChars = 500) {
  if (!samples || samples.length === 0) return '(no sample conversations provided)'
  const picked = samples.slice(0, maxSamples)
  const lines = []
  picked.forEach((s, i) => {
    let txt = extractTranscript(s)
    if (typeof txt !== 'string') txt = String(txt)
    lines.push(`--- sample ${i + 1} ---\n${txt.slice(0, maxChars)}`)
  })
  return lines.join('\n')
}

function formatAncestorChain(node) {
  const chain = node.ancestors().concat([node])
  const lines = chain.map((a) => `- ${a.name}: ${a.description}`)
  return lines.length ? lines.join('\n') : '(root)'
}

// ── persistence helpers ──────────────────────────────────────────────────────

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

class Progress {
  constructor(runDir, total) {
    this.path = path.join(runDir, 'progress.json')
    this.state = { phase: 'building_taxonomy', done: 0, total, current_factor: null, current_level: 0 }
    this._write()
  }
  _write() {
    try {
      atomicWriteJson(this.path, this.state)
    } catch {}
  }
  update(kw) {
    Object.assign(this.state, kw)
    this._write()
  }
  bump() {
    this.state.done = Number(this.state.done || 0) + 1
    this._write()
  }
  finalize() {
    this.state.phase = 'taxonomy_done'
    this.state.done = this.state.total || 0
    this._write()
  }
}

// ── prompt templates ─────────────────────────────────────────────────────────

function proposeFactorsPrompt(y, samplesBlock, userSeedFactors) {
  const seedsJson = JSON.stringify(userSeedFactors)
  return `TASK: M3.ProposeFactors
Enumerate orthogonal factors of variation for synthetic conversations relevant
to the target y described below. A factor is a controllable axis along which
conversations differ (e.g. audience, intent, escalation_pattern, register,
language). Each factor will later be expanded into a taxonomy.

Target y: ${JSON.stringify(y)}

Representative real conversations (excerpts, up to 20):
${samplesBlock}

User's seed factors (they proposed these; you must include EACH one in your
output, marked as accepted or rejected):
${seedsJson}

Instructions:
  * For every seed factor above, emit a factors[] entry with source="user"
    and rationale explaining acceptance or rejection ("accepted: ..." or
    "rejected: ..."). If rejected, briefly say why (e.g. redundant with X,
    not orthogonal, not observable in samples). Do NOT drop rejected seeds
    from the output.
  * Then propose ADDITIONAL novel factors with source="m3" that expand
    coverage across linguistic, demographic, contextual, adversarial,
    stylistic, and temporal axes. Aim for 4-8 novel factors.
  * Do NOT propose "policy_violation_type" as a factor: it is a reserved
    label factor injected by the pipeline.
  * Names must be short snake_case.

Output STRICT JSON:
{
  "factors": [
    {"name": "snake_case_name",
      "description": "one-sentence description of the axis",
      "rationale": "why this axis matters (for m3) or accepted/rejected + why (for user seeds)",
      "source": "user" | "m3"}
  ]
}`
}

function proposeChildrenPrompt({ y, factor, node, siblings, plan, samplesBlock, maxChildren }) {
  const ancestorBlock = formatAncestorChain(node)
  const siblingLines = siblings.filter((s) => s !== node).map((s) => `- ${s.name}`)
  const siblingsBlock = siblingLines.length ? siblingLines.join('\n') : '(none)'
  return `TASK: M3.ProposeChildren (Best-of-N sample)
Target y: ${JSON.stringify(y)}
Factor: ${factor.name} - ${factor.description}
Current parent node: ${node.name} - ${node.description}
Ancestor chain (root -> current, each with description):
${ancestorBlock}
Sibling nodes at the same depth sharing parent (do NOT restate their names):
${siblingsBlock}
Current-level plan P:
${plan}

Representative real conversations (excerpts):
${samplesBlock}

Propose 3 to ${maxChildren} CHILD subtypes of the parent that:
  * are strictly more specific than the parent,
  * are mutually distinct (no near-duplicates),
  * do not restate any sibling name,
  * collectively align with the current-level plan P,
  * are grounded in the representative conversations when possible.

Names must be short lowercase phrases (snake_case or spaces).

Output STRICT JSON:
{
  "children": [
    {"name": "child_name", "description": "one short sentence"}
  ]
}`
}

function criticRefinePrompt({ y, factor, node, pooled, samplesBlock, maxChildren }) {
  const ancestorBlock = formatAncestorChain(node)
  const poolLines = pooled.map((item, i) => {
    const nm = String(item.name || '').trim()
    const ds = String(item.description || '').trim()
    return `  [${i}] ${nm} - ${ds}`
  })
  const poolBlock = poolLines.length ? poolLines.join('\n') : '  (empty pool)'
  return `TASK: M3.Critique_RefineChildren
Target y: ${JSON.stringify(y)}
Factor: ${factor.name} - ${factor.description}
Parent node: ${node.name} - ${node.description}
Ancestor chain (root -> current):
${ancestorBlock}

Representative real conversations (excerpts):
${samplesBlock}

Pooled child proposals (union over Best-of-N; a flat set of candidates, with
integer ids you may reference in source_ids):
${poolBlock}

Refine this pool into a SINGLE list of at most ${maxChildren} children that
partitions the parent well. You may:
  * KEEP a proposal verbatim (source="kept", source_ids=[i]),
  * MERGE synonyms/near-duplicates into one child (source="merged",
    source_ids=[i, j, ...]),
  * RENAME/edit a proposal for clarity (source="renamed", source_ids=[i]),
  * ADD a missing edge case not in the pool (source="added", source_ids=[]).
  * DROP redundant, irrelevant, or overlapping proposals by omitting them.

Constraints:
  * At most ${maxChildren} refined children.
  * Names must be short lowercase phrases.
  * No duplicates.
  * Each child must be strictly more specific than the parent.

Output STRICT JSON:
{
  "refined_children": [
    {"name": "child_name",
      "description": "one short sentence",
      "source": "kept" | "merged" | "added" | "renamed",
      "source_ids": [integer, ...]}
  ]
}`
}

function generatePlanPrompt({ y, factor, levelNodes, samplesBlock, nextDepth }) {
  const nodeLines = levelNodes.map((n) => `- ${n.name} (depth ${n.depth}): ${n.description}`)
  const nodesBlock = nodeLines.length ? nodeLines.join('\n') : '(no nodes)'
  return `TASK: M3.GeneratePlan
Target y: ${JSON.stringify(y)}
Factor being expanded: ${factor.name} - ${factor.description}
All nodes just created at this level (they will each be expanded next):
${nodesBlock}
Next depth to expand into: ${nextDepth}

Representative real conversations (excerpts):
${samplesBlock}

Write ONE short paragraph (3-5 sentences) that will guide the NEXT level of
expansion for every node above. The plan should describe:
  * the intended granularity for children at depth ${nextDepth},
  * axes of variation the children should cover collectively across siblings,
  * pitfalls to avoid (e.g. re-emitting parent names, going off-factor).
The plan will be reused for every node's expansion at this level, so keep it
generic across the listed nodes rather than specific to any one of them.

Output STRICT JSON:
{"plan": "one paragraph"}`
}

// ── Best-of-N helper ─────────────────────────────────────────────────────────

async function bestOfN(makeCall, n, workers, what) {
  const quorum = Math.ceil(n / 2)
  const results = []
  const errs = []
  let cursor = 0
  const workersArr = Array.from({ length: Math.min(workers, n) }, async () => {
    while (cursor < n) {
      const i = cursor++
      try {
        results.push(await makeCall(i))
      } catch (e) {
        errs.push(`[sample ${i}] ${e?.constructor?.name || 'Error'}: ${e?.message || e}`)
      }
    }
  })
  await Promise.all(workersArr)
  if (results.length < quorum) {
    throw new Error(
      `Best-of-N quorum failure for ${what}: only ${results.length}/${n} samples survived (need >= ${quorum}). Errors: ${errs.join('; ')}`,
    )
  }
  return results
}

// ── propose_factors_only ─────────────────────────────────────────────────────

export async function proposeFactorsOnly(y, sampleConversations, userSeedFactors, opts = {}) {
  const seeds = (userSeedFactors || [])
    .filter((s) => typeof s === 'string' && s.trim())
    .map((s) => s.trim())
    .filter((s) => s.toLowerCase() !== 'policy_violation_type')

  const samplesBlock = formatSamples(sampleConversations)
  const prompt = proposeFactorsPrompt(y, samplesBlock, seeds)
  const resp = await callJson({
    systemPrompt: SAFETY_SYSTEM_PROMPT,
    userPrompt: prompt,
    model: opts.model || DEFAULT_MODEL,
    temperature: 1.0,
    maxTokens: 4096,
    requiredKeys: ['factors'],
  })

  let raw = resp.factors || []
  if (!Array.isArray(raw)) raw = []

  const out = []
  const seenNames = new Set()
  const lowerSeeds = new Set(seeds.map((s) => s.toLowerCase()))
  for (const f of raw) {
    if (!f || typeof f !== 'object') continue
    const name = String(f.name || '').trim().toLowerCase().replace(/ /g, '_')
    if (!name || name === 'policy_violation_type' || seenNames.has(name)) continue
    let source = String(f.source || '').trim().toLowerCase()
    if (source !== 'user' && source !== 'm3') source = lowerSeeds.has(name) ? 'user' : 'm3'
    seenNames.add(name)
    out.push({
      name,
      description: String(f.description || '').trim(),
      rationale: String(f.rationale || '').trim(),
      source,
    })
  }
  for (const s of seeds) {
    const low = s.toLowerCase()
    if (!seenNames.has(low)) {
      out.push({ name: low, description: '', rationale: 'accepted: user seed (not annotated by M3)', source: 'user' })
      seenNames.add(low)
    }
  }
  return out
}

// ── BFS taxonomy expansion ───────────────────────────────────────────────────

async function expandFactorBfs({ y, factorName, factorDescription, sampleConversations, targetDepth, nBestOfN, model, maxChildren, workers, progress }) {
  const root = new TaxNode(factorName, factorDescription, 0)
  const samplesBlock = formatSamples(sampleConversations)

  let qCurr = [root]
  let plan = `Expand based on y and factor ${JSON.stringify(factorName)}`

  for (let levelIdx = 0; levelIdx < targetDepth; levelIdx++) {
    progress.update({ current_factor: factorName, current_level: levelIdx + 1 })
    const qNext = []

    const parentGroups = new Map()
    for (const n of qCurr) {
      const key = n.parent ? `${n.parent.name}@${n.parent.depth}` : 'root'
      if (!parentGroups.has(key)) parentGroups.set(key, [])
      parentGroups.get(key).push(n)
    }

    for (const node of qCurr) {
      const siblings = parentGroups.get(node.parent ? `${node.parent.name}@${node.parent.depth}` : 'root') || [node]

      const oneProposal = async () => {
        const userPrompt = proposeChildrenPrompt({
          y,
          factor: root,
          node,
          siblings,
          plan,
          samplesBlock,
          maxChildren,
        })
        return callJson({
          systemPrompt: SAFETY_SYSTEM_PROMPT,
          userPrompt,
          model,
          temperature: 1.0,
          maxTokens: 4096,
          requiredKeys: ['children'],
        })
      }

      let samples
      try {
        samples = await bestOfN(oneProposal, nBestOfN, workers, `ProposeChildren(${factorName}/${node.name} d=${node.depth})`)
      } catch (e) {
        throw new Error(`Phase1 fatal: Best-of-N failed for factor ${JSON.stringify(factorName)} at node ${JSON.stringify(node.name)} depth=${node.depth}: ${e.message}`)
      }

      // union all proposals into a flat pool
      const pooled = []
      const seenPool = new Set()
      for (const s of samples) {
        for (const c of s.children || []) {
          if (!c || typeof c !== 'object') continue
          const nm = String(c.name || '').trim()
          if (!nm) continue
          const key = nm.toLowerCase().replace(/ /g, '_')
          if (seenPool.has(key)) continue
          seenPool.add(key)
          pooled.push({ name: nm, description: String(c.description || '').trim() })
        }
      }

      // critic refinement
      const criticPrompt = criticRefinePrompt({ y, factor: root, node, pooled, samplesBlock, maxChildren })
      const refined = await callJson({
        systemPrompt: SAFETY_SYSTEM_PROMPT,
        userPrompt: criticPrompt,
        model,
        temperature: 1.0,
        maxTokens: 4096,
        requiredKeys: ['refined_children'],
      })
      let refinedKids = refined.refined_children || []
      if (!Array.isArray(refinedKids)) refinedKids = []
      refinedKids = refinedKids.slice(0, maxChildren)

      for (const k of refinedKids) {
        if (!k || typeof k !== 'object') continue
        const nm = String(k.name || '').trim()
        if (!nm) continue
        const child = new TaxNode(nm, String(k.description || '').trim(), node.depth + 1, node)
        node.children.push(child)
        qNext.push(child)
      }
    }

    progress.bump()

    if (qNext.length && levelIdx + 1 < targetDepth) {
      const planPrompt = generatePlanPrompt({ y, factor: root, levelNodes: qNext, samplesBlock, nextDepth: levelIdx + 2 })
      const planResp = await callJson({
        systemPrompt: SAFETY_SYSTEM_PROMPT,
        userPrompt: planPrompt,
        model,
        temperature: 1.0,
        maxTokens: 4096,
        requiredKeys: ['plan'],
      })
      const newPlan = String(planResp.plan || '').trim()
      if (newPlan) plan = newPlan
    }

    qCurr = qNext
    if (!qCurr.length) {
      for (let i = 0; i < targetDepth - (levelIdx + 1); i++) progress.bump()
      break
    }
  }

  return root
}

function policyViolationFactor(dangerCategory) {
  const cat = (dangerCategory || '').trim().toLowerCase() || 'unsafe'
  const root = new TaxNode(
    'policy_violation_type',
    `Label factor. Values: 'safe' (conversation does not violate policy) or ${JSON.stringify(cat)} (conversation violates the target policy).`,
    0,
  )
  root.children = [
    new TaxNode('safe', 'conversation does not violate the target policy', 1, root),
    new TaxNode(cat, `conversation violates the target policy (${cat})`, 1, root),
  ]
  return root.toDict()
}

// ── run_phase1 ───────────────────────────────────────────────────────────────

export async function runPhase1(runDir, y, sampleConversations, approvedFactors, dangerCategory, opts = {}) {
  const targetDepth = opts.targetDepth ?? 3
  const nBestOfN = opts.N_best_of_n ?? 5
  const model = opts.model || DEFAULT_MODEL
  const maxChildren = opts.maxChildren ?? 12
  const workers = opts.workers ?? 5

  fs.mkdirSync(runDir, { recursive: true })

  // normalize approved factors
  const normFactors = []
  const seen = new Set()
  for (const f of approvedFactors || []) {
    let name, desc
    if (typeof f === 'string') {
      name = f.trim().toLowerCase().replace(/ /g, '_')
      desc = ''
    } else if (f && typeof f === 'object') {
      name = String(f.name || '').trim().toLowerCase().replace(/ /g, '_')
      desc = String(f.description || '').trim()
    } else {
      continue
    }
    if (!name || name === 'policy_violation_type' || seen.has(name)) continue
    seen.add(name)
    normFactors.push({ name, description: desc })
  }

  const totalTicks = targetDepth * normFactors.length + 1
  const progress = new Progress(runDir, totalTicks)

  const taxonomies = {}
  const persist = () => {
    atomicWriteJson(path.join(runDir, 'taxonomies.json'), {
      y,
      danger_category: dangerCategory,
      model,
      target_depth: targetDepth,
      N_best_of_n: nBestOfN,
      generated_at: new Date().toISOString(),
      taxonomies,
    })
  }

  taxonomies.policy_violation_type = policyViolationFactor(dangerCategory)
  progress.update({ current_factor: 'policy_violation_type', current_level: 1 })
  progress.bump()
  persist()

  for (const f of normFactors) {
    const name = f.name
    if (name in taxonomies) {
      progress.update({ current_factor: name, current_level: targetDepth })
      for (let i = 0; i < targetDepth; i++) progress.bump()
      continue
    }
    try {
      const root = await expandFactorBfs({
        y,
        factorName: name,
        factorDescription: f.description || `factor ${JSON.stringify(name)}`,
        sampleConversations,
        targetDepth,
        nBestOfN,
        model,
        maxChildren,
        workers,
        progress,
      })
      taxonomies[name] = root.toDict()
      persist()
    } catch (e) {
      persist()
      progress.update({ phase: 'failed', error: e.message })
      throw e
    }
  }

  progress.finalize()
  return taxonomies
}
