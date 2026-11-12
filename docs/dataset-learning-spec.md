# Dataset Learning — Build Spec

> Historical v1 build spec. The current engine is `src/dataset-learning-v2/`;
> see `CONTRACT-V3.md` for the current agent boundaries and gate behavior.

A new "dataset learning" capability inside the app. It ports the
**automated prompt optimization (APO)** algorithm from the gold-miner reference
app into this app as a plain ESM JavaScript module + a new React page — with
**zero Pinterest references**.

## 1. Hard rules (non-negotiable)

1. **Port the algorithm verbatim.** Copy gold-miner's logic — thresholds,
   prompt strings, JSON strategies, formula, ordering, constants — byte-for-byte
   in semantics. Do NOT "improve", rename thresholds, or tweak defaults.
2. **Forbidden tokens.** The new code must NEVER contain (in code, comments,
   strings, or filenames): `pinterest`, `pinimg`, `pintools`, `pinternal`,
   `pindeploy`, `pins`, `helix`, `nimbus`, `x-authenticated-pinterest`,
   `i.pinimg.com`, `PrismaMariaDb`, `@prisma/adapter-mariadb`,
   `getPintoolsContext`, `loadPinternalConfig`, `GEN_AI_PROXY_URL`, `HELIX_*`.
   grep must return zero hits over `src/dataset-learning/` and the touched
   `web/` files.
3. **Only these substitutions are allowed** when porting a gold-miner file:
   - TypeScript → JavaScript (strip types; document params with JSDoc).
   - `@pintools/core/server` `getLogger(...)` → `logger.js` local logger.
   - `@server/prisma` / Prisma client calls → `db.js` SQLite queries.
   - `@server/clients/helix` `chatCompletion` → `llm.js` `chatCompletion`.
   - `@server/utils/get-current-user` → constant `'local'`.
   - Drop image handling entirely: `imageUrls` / `resolveImageContents` /
     `buildPinimgUrl` all become `[]` / no-ops. (This is a text-only dataset
     tool; images are out of scope and are the Pinterest coupling.)
   - Remove `nimbusProject` / `X-PINTEREST-*` and Pinterest branding.
4. **LLM = OpenAI-compatible endpoint via fetch.** No SDK. Base URL + key from
   env (`DEEPSEEK_API_KEY` / `LLM_API_KEY` / `deepseek_key`, `LLM_BASE_URL`
   defaulting to `https://api.deepseek.com/v1`). Keep the `chatCompletion`
   return shape identical to gold-miner.

## 2. Layout

```
src/dataset-learning/
  logger.js      console logger with levels
  db.js          node:sqlite DatabaseSync + all queries (the ONLY file touching SQL)
  csv.js         CSV parse + row fingerprint + split assignment
  llm.js         chatCompletion + guardedChatCompletion + runJsonLLM + config
  prompts.js     all prompt templates (evaluation/reflect/merge/cold-start/ontology-gen)
  ontology.js    ontology types + validation + parse/compare + GENERATION
  metrics.js     computeMetrics, computeRepairRegression, extractLabel
  edit-ops.js    applyStructuredEdits
  gate.js        evaluateGate, gateMetricValue, MIN_REPAIRS, MAX_METRIC_DROP
  apo.js         the training loop (runTraining) + evaluate/reflect/merge/classifier/data helpers
  service.js     createRun / loadRunData / sink / applyRunPolicy / readiness / cancel
  http.js        handleDatasetLearningApi(req,res,urlPath) -> boolean (all routes)
src/index.js     wire: after handleApi(...), also try handleDatasetLearningApi(...)
web/src/pages/DatasetLearning.jsx
web/src/api.js   add helpers
web/src/App.jsx  add nav link + route
web/src/theme.css append styles
docs/dataset-learning-spec.md (this file)
```

Each implementer OWNS disjoint files (see workflow). No two agents touch the
same file.

## 3. SQLite schema (db.js creates it; TEXT for JSON, REAL for floats)

```sql
project(id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, task_type TEXT,
  configuration TEXT, split_train_pct INTEGER DEFAULT 80,
  split_validation_pct INTEGER DEFAULT 0, split_test_pct INTEGER DEFAULT 20,
  created_at TEXT, updated_at TEXT)

ontology(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version INTEGER NOT NULL,
  label_classes TEXT, class_descriptions TEXT, allow_skip INTEGER DEFAULT 0,
  effective_at TEXT, UNIQUE(project_id, version))

dataset_row(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_row_index INTEGER NOT NULL,
  original_payload TEXT, row_fingerprint TEXT NOT NULL,
  dataset_split TEXT NOT NULL, UNIQUE(project_id, row_fingerprint))

label(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, row_id TEXT NOT NULL,
  labeler_type TEXT NOT NULL, labeler_id TEXT, label_value TEXT)

prompt_version(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, provider TEXT,
  model_name TEXT, version INTEGER NOT NULL, prompt_text TEXT,
  user_prompt_template TEXT, output_schema TEXT, is_canonical INTEGER DEFAULT 0,
  evaluation_metrics TEXT)

wf_run(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
  display_name TEXT, scored_question_id TEXT, label_values TEXT, positive_class TEXT,
  output_schema TEXT, eval_model TEXT, batch_size INTEGER, num_epochs INTEGER,
  edit_budget INTEGER, used_self_split INTEGER DEFAULT 0, train_row_ids TEXT,
  val_row_ids TEXT, gate_row_ids TEXT, initial_policy_text TEXT,
  current_policy_text TEXT, total_steps INTEGER, log TEXT, created_at TEXT)

wf_epoch(id TEXT PRIMARY KEY, run_id TEXT NOT NULL, epoch INTEGER NOT NULL,
  start_policy_text TEXT, end_policy_text TEXT, num_steps INTEGER,
  num_accepted INTEGER, num_rejected INTEGER, duration_seconds REAL)

wf_step(id TEXT PRIMARY KEY, run_id TEXT NOT NULL, epoch INTEGER NOT NULL,
  step INTEGER NOT NULL, global_step INTEGER NOT NULL, batch_sample_ids TEXT,
  num_failures INTEGER, num_successes INTEGER, proposals TEXT, selected_edits TEXT,
  policy_before TEXT, policy_after TEXT, candidate_policy TEXT,
  gate_status TEXT, gate_metrics TEXT, skip_reason TEXT,
  raw_llm_responses TEXT, llm_prompts TEXT)

wf_metric(id TEXT PRIMARY KEY, run_id TEXT NOT NULL, split TEXT NOT NULL,
  epoch INTEGER NOT NULL, accuracy REAL, precision REAL, recall REAL, f1 REAL,
  per_class_metrics TEXT, repair_rate REAL, regression_rate REAL,
  UNIQUE(run_id, split, epoch))

wf_sample_eval(id TEXT PRIMARY KEY, run_id TEXT NOT NULL, split TEXT NOT NULL,
  epoch INTEGER NOT NULL, sample_id TEXT NOT NULL, is_correct INTEGER,
  prediction TEXT, optimization TEXT)
```

IDs are `cuid`-style (use a tiny local generator; crypto.randomUUID is fine).
JSON fields stored via `JSON.stringify`; read via `JSON.parse` with `{}`/`[]`
fallbacks. The data layer owns all SQL; no other module writes SQL.

## 4. Module contracts (exact signatures)

### db.js
`getDb()`, `initDb()`, and typed helpers. Required set:
`insertProject(p)`, `getProject(id)`, `listProjects()`,
`insertOntology(o)`, `getLatestOntology(projectId)`,
`insertDatasetRows(rows)`, `getDatasetRows(projectId, split?)`,
`insertLabel(l)`, `getSmeLabels(projectId, rowIds?)`,
`insertPromptVersion(v)`, `getCanonicalPrompt(projectId)`, `getLatestPrompt(projectId)`,
`insertWfRun(r)`, `getWfRun(runId)`, `listWfRuns(projectId)`, `updateWfRun(runId, patch)`,
`upsertWfEpoch(e)`, `insertWfStep(s)`, `upsertWfMetric(m)`, `insertWfSampleEvals(list)`,
`listWfMetrics(runId, split?)`, `listWfSteps(runId)`, `listWfSampleEvals(runId, split?, epoch?)`,
`getRunAcceptedStepCount(runId)`, `getLatestWfMetrics(runId)`.

### llm.js
`chatCompletion(messages, config?) -> {content, finishReason, model, provider, usage?}`
`guardedChatCompletion(messages, config?) -> {response, durationMs, startedAt}`
`runJsonLLM(input) -> {parsed, trace, usage}` (input: `{systemPrompt, userContent, parse, timeoutMs?, maxRetries?}`)
`stripFences(s)`, `stripJsonComments(s)`, `resolveLLMConfig(partial?, overrides?)`.
`LLMConfig`: `{provider, model, maxTokens?, temperature?, reasoningEffort?, timeoutMs?, maxRetries?}`.
Map `max_completion_tokens` → `max_tokens` on the wire; drop `reasoning_effort`
if the provider rejects it (catch and retry without it). Retry transient
errors with backoff (base 500ms, up to `maxRetries`, default 3).

### prompts.js (port verbatim from gold-miner source)
`buildEvaluationSystemPrompt(policyText, outputSchema)`
`buildDefaultOutputSchema(primaryLabelField)`
`buildDefaultUserPromptTemplate(visibleFields)`
`renderUserPromptTemplate(template, fields)`
`buildReflectSystemPrompt(...)` (reflect.ts)
`buildMergeSelectSystemPrompt(...)` (merge-select.ts)
`buildColdStartSystemPrompt()` / `buildColdStartUserContent(description, ontology)` (cold-start-prompts.ts)
`renderOntologyForPrompt(rootQuestions)`
`buildOntologyGenerationSystemPrompt()` / `buildOntologyGenerationUserContent(description, labelValues, sampleRows)` (NEW — see §6)

### ontology.js
`validateOntology(rootQuestions) -> {ok, errors[]}` (port decision-tree-utils + validation)
`validateLabelValue(rootQuestions, labelValue)`
`parseFullLabelValue(content, rootQuestions, outputFieldMap, reasoningField)` (port label-value-parser)
`compareLabelValues(predicted, actual, rootQuestions)` (port label-comparison)
`renderOntologyForPrompt(rootQuestions)`
`flattenQuestions(rootQuestions)`
`generateOntology({taskDescription, labelValues, sampleRows, llm}) -> rootQuestions` (NEW)

### metrics.js
`computeMetrics(yTrue, yPred, labelValues) -> {accuracy, precision, recall, f1, perClass}`
`computeRepairRegression(prevEvals, currEvals) -> {repairRate, regressionRate}`
`extractLabel(raw, primaryLabelField) -> string`

### edit-ops.js
`applyStructuredEdits(policy, edits) -> string`  (ops: append/insert_after/replace/delete)

### gate.js
`evaluateGate(...) -> {passed, metrics, gateEval, numRepairs, numRegressions, metric, metricValue, prevMetricValue, f1, prevF1, reason}`
`gateMetricValue(metrics, metric)`; constants `MIN_REPAIRS = 2`, `MAX_METRIC_DROP = 0.05`.

### apo.js (the loop — port training.ts + evaluate.ts + classifier.ts + reflect.ts + merge-select.ts + data.ts + step-buffer.ts)
`runTraining(ctx) -> Promise<void>` where ctx carries: runId, trainRows, valRows,
gateRows, initialPolicy, outputSchema, primaryLabelField, labelValues, evalConfig,
reasoningConfig, batchSize, numEpochs, editBudget, gateMetric/gateMaxDrop/gateMinRepairs,
sink (from service.js), classify. Also export `evaluateRows`, `createRowClassifier`,
`reflectParallel`, `mergeAndSelect`, `applyStructuredEdits` (re-export from edit-ops),
`shuffledIndices`, `mulberry32`, `selfSplitTrainRows`, `sampleGateRows`,
`projectLabelToQuestion`, `eligibleScoredQuestions`. Keep the exact epoch/step
structure, gate ratcheting, and early-stop from gold-miner `training.ts`.

### service.js
`createRun(projectId, body) -> {runId}`
`loadRunData(runId) -> {trainRows, valRows, gateRows, run, project, outputSchema, primaryLabelField, labelValues}`
`createTrainingSink(runId) -> sink {recordMetrics, recordSampleEvals, recordStep, recordEpoch, recordFinalPolicy}`
`applyRunPolicy(runId) -> {promptText, outputSchema}`
`getReadiness(projectId) -> {canStart, blockers[]}`
`cancelRun(runId)`, `runWf(runId)` (fire-and-forget in-process runner that calls apo.runTraining and marks status).

### http.js
`handleDatasetLearningApi(req, res, urlPath) -> boolean`. Reads body manually
(100KB cap) like monitor-server.js. Routes (see §5). Returns JSON
`res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify(...))`.

## 5. API contract (frontend consumes these)

- `GET    /api/dataset-learning/projects`
- `POST   /api/dataset-learning/projects`  body `{title, description?, taskType?, splitPcts?}`
- `GET    /api/dataset-learning/projects/:id`
- `POST   /api/dataset-learning/projects/:id/upload`  body `{csvText}` → parse/split/store rows (label column = `label` by default)
- `POST   /api/dataset-learning/projects/:id/ontology/generate`  body `{taskDescription}` → `{rootQuestions}`
- `PUT    /api/dataset-learning/projects/:id/ontology`  body `{rootQuestions}` → version bump
- `GET    /api/dataset-learning/projects/:id/ontology`
- `POST   /api/dataset-learning/projects/:id/prompt/cold-start`  body `{taskDescription?}` → `{promptText, outputSchema, userPromptTemplate}`
- `POST   /api/dataset-learning/projects/:id/runs`  body `{scoredQuestionId, labelValues, positiveClass, initialPolicyText?, batchSize?, numEpochs?, editBudget?}` → `{runId}`
- `POST   /api/dataset-learning/runs/:runId/start` → begins in-process run (status → running)
- `GET    /api/dataset-learning/projects/:id/runs`
- `GET    /api/dataset-learning/runs/:runId` → `{run, currentPolicyText, status, totalSteps, progressCurrent?}`
- `GET    /api/dataset-learning/runs/:runId/metrics?split=` → `[{epoch, accuracy, precision, recall, f1, perClassMetrics, repairRate, regressionRate}]`
- `GET    /api/dataset-learning/runs/:runId/steps` → `[{globalStep, epoch, step, gateStatus, numFailures, numSuccesses, skipReason, gateMetrics}]`
- `GET    /api/dataset-learning/runs/:runId/sample-evals?split=&epoch=`
- `GET    /api/dataset-learning/runs/:runId/log`
- `POST   /api/dataset-learning/runs/:runId/cancel`
- `POST   /api/dataset-learning/runs/:runId/apply` → saves final policy as canonical prompt → `{promptText}`

## 6. Ontology GENERATION (new — has no gold-miner equivalent)

`generateOntology` calls the LLM once. Input: task description + the distinct
label values seen in the uploaded data (as a flat list) + a few sample rows.
Output: a decision-tree `rootQuestions` array matching gold-miner's shape:

```js
[{ id, label, cardinality: 'single'|'multi', optional?: boolean,
   options: [{ id, name, description?, followUpQuestions? }] }]
```

The generator must (a) make the primary label question match the dataset's
label column (question id `label`, options = the distinct label values),
(b) allow one or more additional questions inferred from the task description,
(c) return valid JSON only. The client reviews/edits the result, then PUTs it
back — so generation is advisory, never authoritative.

## 7. Frontend (`DatasetLearning.jsx`)

Route `/dataset-learning`, nav label "Dataset Learning". A linear flow with a
left stepper + right panel, reusing `.page/.page-head/.panel/.stat` and theme
tokens. Steps:
1. **Project & data** — create/select project, CSV file input → upload.
2. **Ontology** — task description → generate → editable question/option list → save.
3. **Prompt** — cold-start prompt (auto) → editable textarea.
4. **Run APO** — scored question + positive class (auto-filled), epochs/batch/edit-budget → start.
5. **Climb** — poll run every 1500ms while running; render (a) status line +
   progress, (b) an inline SVG line chart of F1 (and accuracy) per epoch with
   TRAIN vs Validation lines, (c) steps table with gate badges, (d) sample-eval
   table. No chart library — hand-write a small `<svg>` line chart component.
6. **Export** — "Apply as prompt" → show final policy text + copy button.

Add `fetchDatasetLearning*` helpers + a `postJson(url, body)` helper to
`web/src/api.js`. Register in `web/src/App.jsx`. Append any new styles to
`web/src/theme.css` using existing `:root` tokens.

## 8. Verification (must pass before done)

1. `node --check` on every new `.js` file.
2. Forbidden-token grep (§1.2) returns ZERO hits across `src/dataset-learning/`
   and the four touched `web/` files.
3. `node src/index.js --serve` boots; hit the endpoints; run one small APO run
   against DeepSeek and confirm metrics are written and the run reaches
   `succeeded` with no `pinterest` string in any log/response.
