# Synthetic Data Generation — Port Spec

Port the **Simula** synthetic-data pipeline from Pintercept into
`retrodict-browser` as a new page + backend module. **Zero Pinterest** —
no Pinterest code coupling (auth/Envoy gateway/image downloader), no
Pinterest API/endpoint ever called, and no "Pinterest" string anywhere
including prompt prose.

Reference: `/Users/silibama/Documents/dreambox/Pintercept-main/simula/`

## 1. What Simula does

Generates synthetic **user-to-user direct-message conversations** (plus a label)
for training a content-moderation classifier. Four phases + safe-labeling:

1. **Taxonomy** (`phase1_taxonomy.py`, Algorithm 1) — level-scoped BFS
   expansion of "factors" (axes of variation) into taxonomies, via
   Best-of-N propose + critic-refine + per-level plan LLM calls. A reserved
   `policy_violation_type` factor is a fixed 2-leaf `{safe, <category>}` tree.
2. **Strategies** (`formulate_plan.py`) — LLM formulates 4–8 sampling
   strategies; each has `label_scope` (safe | category), a `weight`, and
   `taxonomy_node_filters` (include/exclude prefixes). Weights renormalized to
   0.5/0.5 per scope.
3. **Generation** (`phase2_generation.py`, Algorithm 2) — per accepted sample:
   pick a strategy, sample one leaf per factor, generate K=5 scenario
   meta-prompts, optionally complexify, generate a transcript, then a
   point-wise + double-critic refinement loop (max 3 iters). Dedup against
   seeds + prior rows. Append to `generated.csv`.
4. **Decontamination** (`decontam.py`, §3.2) — 13-gram Jaccard ≥ 0.8 filter
   against seed corpora + prior rows (MinHash prefilter).
5. **Safe-labeling** (`label_safes.py`) — judge-variants label a batch of
   "safe" rows (used when no negatives were uploaded).

## 2. LLM swap (Envoy → DeepSeek)

`envoy_client.call_text(model, messages, jwt, reasoning_effort, …)` routes to
OpenAI/Gemini/Navigator/Bedrock with Pinterest Host + JWT + `X-PINTEREST-*`
headers. **Replace** with the existing OpenAI-compatible client at
`../dataset-learning/llm.js` (`chatCompletion`, `guardedChatCompletion`,
`runJsonLLM`, `stripFences`, `stripJsonComments`). All `model` strings map to
`deepseek-chat` (or `LLM_MODEL`); `reasoning_effort` is dropped (DeepSeek has
no such param; our client already retries without it). No JWT, no Host header,
no Pinterest project header. The ONLY remote host remains `api.deepseek.com`.

Implement a Simula-specific `_callJson({systemPrompt, userPrompt, temperature,
maxTokens, requiredKeys})` in the new module: it wraps `chatCompletion`,
extracts the first balanced JSON object (Simula's `_extract_balanced_json`),
and runs the same REPAIR retry loop (append failed reply + "REPAIR THE JSON"
turn, up to 3 tries).

## 3. Prompt generalization (the ONLY "Pinterest" strings to rewrite)

| Source | Rewrite |
|---|---|
| `SAFETY_SYSTEM_PROMPT` (phase1) + phase2 `SAFETY_SYSTEM_PROMPT` | "a **Pinterest** content-moderation classifier for user-to-user DM conversations" → "a content-moderation classifier for user-to-user direct-message conversations" |
| `SYSTEM_PROMPT` (formulate_plan) | same rewrite |
| `run_pipeline._compose_y` | "A dataset of user-to-user **Pinterest** DM conversations labeled as …" → "A dataset of user-to-user direct-message conversations labeled as …" |
| phase2 `SCENARIOS_USER`/`WRITER_USER`/etc. (any "Pinterest policy" prose) | "Pinterest policy violation" → "policy violation" |
| phase1 CLI fallback `y` | "user-to-user DM conversations" (already generic) |
| `frontend/src/App.tsx` lowercase "pinterest" | removed in the new page |

Every other prompt string is ported **verbatim** (the task shapes, JSON
schemas, HARD RULES, category lists HATE_SPEECH/GRAPHIC_VIOLENCE/SELF_HARM/
DANGEROUS_GOODS/HARASSMENT/PORN are safety-domain content, kept as-is).

## 4. Run-dir contract (kept file-based, mirroring Simula)

Runs live at `retrodict-browser/runs/synthetic/<name>/`:

```
config.json             {danger_category, num_positives, num_negatives,
                         generation_mode, target_depth, N_best_of_n, k_scenarios,
                         complexity_ratio, max_refine_iters, max_children, workers,
                         model (all→deepseek-chat), reasoning_effort (ignored)}
approved_factors.json   {"factors": [{name, description, source, rationale}]}  (or list)
positives.csv / negatives.csv   seed CSVs (transcript column)
taxonomies.json         {"taxonomies": {factor: node_tree}}
strategies.json         {"strategies": [...]}
outputs/generated.csv   header: [row_id, label_scope, transcript, factors, ...]
decontamination_log.jsonl
progress.json           {phase, done, total, ...}
status.json             {status, error?}
```

Pipeline runs **in-process** (like dataset-learning `runWf`), writing progress/
status atomically; the UI polls `progress.json` + `status.json`. It does NOT
spawn subprocesses.

## 5. Module contracts (port targets)

```
src/synthetic-data/
  llm.js        _callJson + _extractBalancedJson (imports ../dataset-learning/llm.js)
  taxonomy.js   proposeFactorsOnly(y, samples, seeds) -> [{name,description,rationale,source}]
                runPhase1(runDir, y, samples, approvedFactors, dangerCategory, opts) -> {factor: tree}
                (TaxNode tree, _propose/_critic/_plan prompts, _bestOfN, SAFETY_SYSTEM_PROMPT)
  formulate.js  formulateStrategies(y, taxonomies, dangerCategory, targetNPerClass) -> strategies
                validateStrategies(...)  (_fixPolicyFilter, _renormalizeWeights, SYSTEM_PROMPT)
  generate.js   runPhase2(runDir, y, taxonomies, strategies, targetPerScope, opts, seedTexts) -> summary
                (SampleSingleMix, scenarios, complexify, writer, pointwise+double critics,
                 refine loop, runaway guard, DedupIndex-backed dedup)
  decontam.js   normalizeTranscript(text), DedupIndex, runDecontamination(csvPath, seedPaths, opts) -> stats
  labelSafes.js judgeRow/runShard (JUDGE_SYSTEM_VARIANTS) -> label safe rows
  pipeline.js   runPipeline(runDir, {phase})  — orchestrates the 4 phases, progress/status
  http.js       handleSyntheticApi(req,res,urlPath) -> boolean
src/index.js    wire handleSyntheticApi (chain after handleDatasetLearningApi)
```

## 6. API endpoints (frontend consumes)

- `POST /api/synthetic/create`  {runName, generationMode, numPositives, numNegatives,
  dangerCategory, seedFactors?, positivesCsvText?, negativesCsvText?}
- `GET  /api/synthetic/runs`
- `GET  /api/synthetic/runs/:name`
- `POST /api/synthetic/runs/:name/propose-factors`  {seedFactors} -> {factors}
- `POST /api/synthetic/runs/:name/approve-factors`  {factors} -> starts pipeline (in-process)
- `GET  /api/synthetic/runs/:name/progress`
- `GET  /api/synthetic/runs/:name/status`
- `GET  /api/synthetic/runs/:name/preview`  -> generated.csv rows (post-decontam)
- `GET  /api/synthetic/runs/:name/download` -> generated.csv
- `POST /api/synthetic/runs/:name/stop`

## 7. Frontend (`web/src/pages/SyntheticData.jsx`, route `/synthetic-data`)

Linear workflow mirroring Pintercept: (1) create run (mode, counts, category,
seed CSVs), (2) propose factors → review/approve, (3) run (progress bar +
phase), (4) preview generated table + download CSV. Reuse theme tokens +
`.page/.panel/.stat` + the SVG chart approach from DatasetLearning where useful.

## 8. Verification (must pass before done)

1. `node --check` every new `.js`; `vite build` passes.
2. Forbidden-token grep over `src/synthetic-data/`, the new page, and the
   touched files returns **zero** hits for `pinterest|pinimg|pintools|pinternal|
   pindeploy|helix|nimbus|envoy|get_jwt_token|X-PINTEREST|pinadmin|genai.pinadmin`
   and whole-word `pins`. The only remote host is `api.deepseek.com`.
3. End-to-end smoke test: create run with a tiny seed CSV + category, propose
   factors, approve, run the 4 phases against DeepSeek, confirm `generated.csv`
   + `progress.json`/`status.json` are written and the run reaches success with
   no Pinterest string in any artifact.
