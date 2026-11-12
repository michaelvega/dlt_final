---
name: procept-foundry
description: Use the Procept Foundry Dataset Learning demo (a browser-only automated prompt optimization app) and guide a user through it end to end. Use when the user wants to run, set up, or understand the app, turn a CSV into a learned rules snippet, pick a grading mode, choose epochs or a model, read the run dashboard, fix run errors, run the Node CLI, or deploy the site. Also use for questions like "how do I use this", "what CSV do I need", "why was my epoch rejected", or "walk me through it".
---

# Procept Foundry — Dataset Learning

## What it does (say this first, in one breath)

The user brings a CSV of example tasks plus a way to grade answers. The app
learns a short, numbered list of **rules** (a "taxonomy") from the rows a model
gets wrong, tests each proposed change on held-out rows, and keeps only changes
that help. The result is a plain-text **snippet** the user pastes into their
own system prompt. No fine-tuning, no GPUs, no backend.

Everything runs in the user's browser. Data is stored in IndexedDB (per
browser). LLM calls go straight to OpenRouter with the user's own key (BYOK).

## Who is reading this

- **A human**: use the "Human quick path" below. Be brief, give one next action at a time.
- **Claude helping a human**: follow "Guiding a user" below. Do the work you can do (inspect their CSV, draft the prompt template, pick the grading mode) and only ask for what you cannot know.
- **Claude operating the repo** (editing code, running the CLI, building): read "Working in the repo" and the rules in `CLAUDE.md`.

## Human quick path (about 5 minutes, ~2 epochs)

1. `npm install && npm --prefix web install && npm run dev`, then open http://localhost:5173 (needs Node >= 22). Or open the deployed site, which needs nothing installed.
2. Click **OpenRouter key** in the header, paste a key (`sk-or-...`, from openrouter.ai/keys), press **Test key**. Use a key with a small credit limit.
3. Under **Quick start** click **FrontierScience** or **ResearchRubrics**. This creates a project, fills the form, and uploads the sample CSV. It does **not** start the run.
4. Press **Start 2 epochs**. Keep the tab open and visible.
5. Watch the dashboard. When an epoch is accepted, the **Your snippet** panel fills in. **Copy snippet** or **Download .txt** and paste it into your system prompt.

## The UI, in the order the user sees it

Header stepper: **1 Data → 2 Setup → 3 Run → 4 Snippet**. The first-visit
**Guide** modal (re-open from the header) is a five-card walkthrough.

| Area | What it is | Notes |
|---|---|---|
| Hero | Shown only with no projects | Key and preset shortcuts |
| Key gate | Key + "Test key" + Advanced: model id | Default model `qwen/qwen3.8-flash`; stored under `procept-foundry.*` in localStorage |
| Setup wizard | Data → Grading → Prompt → Review | Auto-configures from the CSV header; user can override |
| Run dashboard | Epoch count box, Start / Continue, progress, metric chart, live log, taxonomy panel | Polls every 3 s |
| Snippet (Deliverable) | The learned rules as pasteable text | Optional citation instruction toggle |
| Explorer | Per-epoch and per-row history, edits, accept/reject reasons | Use it to explain *why* |

## CSV requirements

- One header row, then one row per example. UTF-8. Quote fields that contain commas or newlines.
- **Aim for 20+ rows.** 20% is held out as a fixed validation set; the rest trains. Fewer than 20 works but the gate is noisy and the app warns.
- Duplicate rows are dropped automatically.
- At least one **input column** (the task or question) and **one way to grade** (below).
- Column names become `{{placeholders}}` in the prompt template.
- **Never put the answer or rubric into the prompt template.** The student model must not see them. The app blocks this with a validation error.

See `references/csv-recipes.md` for ready-made CSV shapes and templates.

## Choosing a grading mode (the most important decision)

Ask: "Is there one correct short answer, or is the answer open-ended?"

| Mode | Use when | Required setup |
|---|---|---|
| **Exact answer** (`open_ended = 0`) | Labels, numbers, short answers with one right value | Pick the **golden column** |
| **Per-row rubric** (`open_ended = 1`, `rubric_mode = per_row`) | Open-ended answers where each row has its own checklist | Pick the **rubric column** (text, or JSON list of `{criterion, weight, axis}`) |
| **Global rubric** (`open_ended = 1`, `rubric_mode = global`) | Every row is judged by the same criteria (tone, format, policy) | Write the rubric in the **rubric** box |

Optional: a **sample answer column** gives the rewriter a plain reference answer.
It is not a rubric; free-form sample answers alone are **not** enough for
open-ended grading, so add a short rubric as well.

Rule of thumb for Claude: if the user's data has a column named like
`label|answer|golden|solution`, propose Exact. If it has `rubric|criteria`,
propose Per-row. If neither, propose Global and help draft 3–6 criteria.

## Prompt template and output format

- **Task prompt** uses `{{column}}` placeholders, e.g. `Answer the question accurately.\nQuestion: {{problem}}`. Use at least one input column. `{{taxonomy}}` is filled in by the engine and may be placed explicitly; otherwise the rules are provided for you.
- **Output format** must be valid JSON describing the model's reply shape, e.g. `{"answer": "a short free-form answer"}`. ResearchRubrics also asks for `cited_rules` and `explanation`, which lets the engine learn which rules are used.
- The prompt is the *task*, not the rules. Rules are learned; do not pre-write them.

## Advanced knobs (leave at defaults unless there is a reason)

| Field | Default | Meaning | Change when |
|---|---|---|---|
| Holdout | 0.2 (0.05–0.5) | Fraction held out for the gate | Small data: 0.2–0.3 |
| Edit budget | 3 | Max rewriter edits per epoch | Rules churn too fast → 1–2 |
| New rules / epoch | 2 | Max new rules from meta step | |
| Rule edits / epoch | 3 | Max edits from meta step | |
| Min citations | 5 | Citations before a rule is judged | Tiny data → lower |
| Epochs | 2 | Epochs per Start press | Real run: 5–10 |

## What happens each epoch (so you can explain results)

1. Sample half of the training pool. The student answers every sampled row using the current accepted rules.
2. The grader (the only agent that sees the rubric) scores each answer.
3. If at least 2 rows are wrong, a blind **diagnostician** groups them into at most 3 root causes, then a **rewriter** proposes up to *edit budget* rule edits (`append`, `edit`, `combine`). A **meta** agent only deletes clearly bad or overfit rules.
4. The candidate rules are scored on the fixed holdout.
5. **Gate**: accept only if at least **2 repairs** (wrong → right) and metric drop / regressions are within **5%**. The very first epoch is always accepted as the baseline.
6. Accepted → candidate becomes the current rules. Rejected → rules roll back.
7. **3 consecutive rejections** trigger a restart attempt with a fresh approach.

Plain-language translations for the user:
- "Accepted": the new rules fixed things without breaking others. 
- "Rejected": the proposal did not clear the gate; nothing is lost, the old rules stand.
- Several rejections in a row at high accuracy is normal: there is little left to fix.
- Flat metric after many epochs: the data may be too small, too noisy, or the rubric too vague.

## Guiding a user (Claude playbook)

Goal: get from "I have some data" to a pasted snippet with the fewest decisions
for the user. Do not dump this whole document on them.

1. **Orient in two sentences** (what it does, what they need: a CSV and an OpenRouter key). Ask only: "Do you have a CSV, or should we try a sample?"
2. **No data? Start with a preset.** FrontierScience (short rubric-graded Q&A) or ResearchRubrics (domain prompts with rubric JSON). Tell them the preset will not start until they press Start, so it is safe to click.
3. **Has data? Inspect it yourself** if you have file access (`head`, row count, column names) before asking questions. Then propose, in one message: input column(s), grading mode and column, task prompt, output format, holdout. Ask for a single "OK?".
4. **Check these before Start** (they cause most failures):
   - Key present and "Test key" is green.
   - 20+ rows, no answer/rubric column in the prompt template.
   - Output format is valid JSON.
   - They changed nothing since last save, or they pressed **Update project** (Start is disabled when the setup is dirty).
   - Only one run at a time per tab.
5. **First run: 2 epochs.** It is cheap and shows whether the pipeline works. After, suggest 5–10 epochs if accuracy moved or rules look useful.
6. **Set cost expectations honestly.** Each epoch makes many LLM calls (student + grader per row, plus the learning agents), billed to their key. More rows and more epochs cost more. Suggest a credit-limited key and a cheap model; don't promise a number.
7. **While running**: remind them to keep the tab open and visible (closing it stops the in-flight epoch; completed epochs are saved). Narrate from the live log rather than guessing.
8. **After**: help them read the metric chart, interpret accepted/rejected epochs (see above), then copy the snippet into their system prompt and re-test on fresh examples. Offer to write a small before/after comparison.
9. **Offer next steps, not homework**: more rows, tighter rubric, a second run, or a different model.

Tone: plain words, short steps, no jargon without a gloss (say "held-out rows",
not "validation split"; "rules", not "taxonomy", unless they use the term).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Your OpenRouter key was rejected" (401) | Wrong or revoked key | Re-paste, press **Test key**, or create a new one |
| "Out of OpenRouter credits" (402) | Key limit reached | Add credits at openrouter.ai/credits, then **Continue** |
| "Rate limited" (429) | Provider throttling | Wait a minute and Continue, or change model under Advanced in the key dialog |
| "Network problem" / Failed to fetch | Offline, VPN, ad blocker | Disable the blocker for the page, Continue |
| Start button disabled | See the reason shown under it: no project saved, setup changed, no rows, run in progress | Follow the message; usually **Update project** |
| Prompt validation error mentions the answer/rubric column | Template leaks the grading column | Use a different input column |
| "Prompt uses {{x}} but your CSV has no such column" | Typo in a placeholder | Match the header exactly (case-sensitive) |
| "Run was interrupted" | Tab closed or reloaded mid-epoch | Press Continue; it resumes at the next epoch |
| Preset button fails (HTTP 404) | Sample CSVs missing from the build | `npm run build && ls web/dist/data` |
| All data gone | Site data cleared or different browser/profile | Data is per browser; re-import the CSV |
| Metric never improves | Too few rows, vague rubric, or a model too weak/strong for the task | More rows (30–100), sharper criteria, try another model |
| Every epoch rejected | Gate needs 2+ repairs; train sample may have too few wrong rows | Harder data, more rows, or accept the current rules |

## Working in the repo (Claude as developer)

Read `CLAUDE.md` first. Key points:

- Static app only: no Express, no `/api`, no proxy, no secret in the bundle.
- Shared algorithm files (`engine.js`, `agents.js`, `metrics.js`, `prompts.js`, `schema.js`) must not import `node:*` or browser globals. Algorithm changes go there so the CLI and web stay identical.
- `db.js` and `web/src/engine/db.browser.js` must stay in sync; browser entry points must `await initDb()`.
- New browser behavior goes in `web/src/api.js`. `http.js` is reference-only.
- Sample CSVs live only in `data/`; the build copies them.
- Verify: `node --check src/dataset-learning-v2/<file>.js`, `npm run build`, `ls web/dist/data`, optionally `npm run preview`.

Useful entry points: `web/src/views/setup/formModel.js` (form defaults, validation, grading-mode logic), `web/src/lib/runState.js` (friendly errors, run phase), `web/src/lib/snippet.js` (snippet text), `src/dataset-learning-v2/CONTRACT-V3.md` (agent boundaries and gate).

### Node CLI (no UI)

```bash
cp .env.example .env        # set OPENROUTER_API_KEY=sk-or-v1-...
npm run smoke               # tiny built-in CSV, 2 epochs, real LLM calls
npm run frontier            # 5 epochs, data/frontier-sample.csv
npm run research            # 2 epochs, data/research-sample.csv
npm run research:sample     # 5 epochs, data/research-with-samples.csv
```

Overrides: `DL_CSV_PATH`, `DL_DB_PATH`, `LLM_MODEL`, `LLM_BASE_URL`. These make
paid API calls; confirm with the user before running them. Never print or
commit the key (`.env` is gitignored).

### Deploy

`npm run build` emits `web/dist` (`base: './'`, works at any path).
`.github/workflows/deploy.yml` publishes to GitHub Pages on push to `main`
(Settings → Pages → Source: GitHub Actions). Pages on a **private** repo needs a
paid GitHub plan; otherwise host `web/dist` on any static host.

## Safety and privacy notes to pass on

- The key lives in the browser's localStorage; anyone with that browser profile can read it. Use a limited key and remove it on shared machines.
- CSV rows are sent to OpenRouter and the chosen model provider. Don't upload data the user isn't allowed to share.
- No data is sent anywhere else; there is no server.
