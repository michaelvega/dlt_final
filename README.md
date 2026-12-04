# Learned prompt rules for 2D hybrid perovskite generation

A language model with frozen weights writes a VASP 5 POSCAR for an n = 1 <100>
2D hybrid perovskite from a spacer cation (SMILES), a B-site metal and an X-site
halide. A gated loop learns a short list of prompt rules from the deductions of
a deterministic checker (`sft_data/checker.py`). Nothing is trained or
fine-tuned.

Code: <https://github.com/michaelvega/dlt_final>

## Headline result

With `claude-sonnet-5-5` over 23 epochs, **mean checker reward on the 12-row
holdout rose from 0.236 (epoch 1 rules) to 0.683 (epoch 22, final accepted
rules)**. Valid structures rose from 1/12 to 7/12. The holdout is reused by the
gate every epoch, so accepted rule sets are partly selected on it.

## Setup

Tested on macOS with Python 3.14.7 and Node.js 22.22.2 (Node 22.19 or newer is
required). Run all commands from the top level of the extracted zip.

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm install
```

## Reproduce the headline number (offline, no API key)

```bash
.venv/bin/python experiments/perovskite-rsi/reproduce_headline.py
```

Expected output:

```
epoch  1: holdout mean reward 0.236   valid 1/12   zero-score 7/12
epoch 22: holdout mean reward 0.683   valid 7/12   zero-score 1/12
```

This re-scores the structures the model wrote during the run (`finalreps/`) with
the checker. Replies that contained no POSCAR score 0.

## Reproduce the report's tables, statistics and results figure (offline)

```bash
.venv/bin/python experiments/perovskite-rsi/reproduce_report.py
```

This re-scores every saved answer from all five runs and prints the no-rules
baseline, the Sonnet holdout, outcome, loss and per-input tables, the Terra
tools ablation with its p-values, the 10-epoch blocks and the best gate scores.
It writes the results figure to `repro/results.png`. It takes under a minute on
a multi-core laptop. Standard errors are the closed-form limit of the
row bootstrap, so they can differ from a resampled estimate by about 0.001.

## Tests and data preparation

```bash
npm test                 # unit tests and checker integration tests, no LLM calls
npm run perovskite:csv   # rebuilds data/perovskite-sft.csv and perovskite-test.csv
```

## Rerun the experiments (paid API calls)

LLM sampling is not deterministic and hosted models can change, so a rerun will
not give the same numbers. The saved runs listed below are the record of the
reported results.

Copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY`. For the GPT runs, add
a line `OPENAI_API_KEY=...`. The commands write to `repro/` so the saved runs are
not touched. A command without `--resume` deletes any database already at
`DL_DB_PATH`.

Claude Sonnet 5.5, 23 epochs, no tools (about $400):

```bash
DL_PROGRAMS=0 DL_DB_PATH=repro/sonnet/perovskite-rsi.db DL_EPOCHS=3 DL_CONCURRENCY=8 \
  npm run perovskite
DL_PROGRAMS=0 DL_DB_PATH=repro/sonnet/perovskite-rsi.db DL_EPOCHS=20 DL_CONCURRENCY=6 \
  LLM_MAX_TOKENS=48000 LLM_TIMEOUT_MS=900000 npm run perovskite -- --resume
```

GPT-6.1 Terra, 50 epochs, with and without tools ($44.93 and $38.43 in the saved runs):

```bash
export DL_PROVIDER=openai LLM_MODEL=gpt-6.1-terra DL_EPOCHS=50
export LLM_PRICE_IN_PER_M=1.00 LLM_PRICE_CACHED_IN_PER_M=0.05 LLM_PRICE_OUT_PER_M=5.00
DL_DB_PATH=repro/terra-tools/perovskite-rsi.db npm run perovskite
DL_PROGRAMS=0 DL_DB_PATH=repro/terra-notools/perovskite-rsi.db npm run perovskite
unset DL_PROVIDER LLM_MODEL DL_EPOCHS LLM_PRICE_IN_PER_M LLM_PRICE_CACHED_IN_PER_M LLM_PRICE_OUT_PER_M
```

GPT-6 Luna (24 epochs, tools) and Qwen3.8-27B (8 epochs, tools), the two runs
that stayed near zero. Qwen needs your own vLLM server serving
`qwen3.8-27b-4bit` on port 8000, with its key in `.env` as `LOCAL_LLM_API_KEY`:

```bash
DL_PROVIDER=openai DL_EPOCHS=24 DL_DB_PATH=repro/luna/perovskite-rsi.db npm run perovskite
DL_PROVIDER=local DL_EPOCHS=8 DL_DB_PATH=repro/qwen/perovskite-rsi.db npm run perovskite
```

Model-written tools are sandboxed with `sandbox-exec` on macOS only. On other
systems they run unsandboxed, so use a container or VM for runs with tools.

## Saved results

| Path | Contents |
|---|---|
| [`experiments/perovskite-rsi/REPORT.md`](experiments/perovskite-rsi/REPORT.md) | Sonnet 5.5 run: per-epoch tables, final rules, logs and database alongside |
| [`experiments/perovskite-rsi/REPORT-terra.md`](experiments/perovskite-rsi/REPORT-terra.md) | Terra runs, tools vs no tools, and the model comparison |
| `experiments/perovskite-rsi/terra-tools/`, `terra-notools/` | Terra databases, logs, spend and final rules |
| `finalreps/` | Every POSCAR from the Sonnet run, with rewards in `index.csv` |
| `runs/` | Raw run directories, including the stopped Qwen3.8-27B and GPT-6 Luna runs |

## Data and model checkpoints

- **Checkpoints:** none. No model was trained or fine-tuned for these results;
  the learned state is the rule text in `final-rules.json`.
- **Data needed to reproduce:** all included. `sft_data/train.jsonl`,
  `validation.jsonl` and `test_prompts.jsonl` hold the prepared inputs, and
  `npm run perovskite:csv` converts them to the CSVs in `data/`. The checker
  needs only `sft_data/checker_calibration.json`.
- **Source data:** `sft_data/metadata.csv` lists each compound with its DOI, CIF
  URL (2D perovskite database at `pdb.nmse-lab.ru`), split and the corrections
  applied (`reconstruction` column).
- **Not included:** the per-structure `sft_data/train_data/` POSCARs. They are
  needed only to rebuild the checker calibration (`checker.py calibrate`) or the
  evaluation references (`evaluate.py build-refs`), both of which are included
  prebuilt.

---

# Procept Foundry — Dataset Learning (web demo)

The **Dataset Learning** tab from Procept Foundry, extracted into a single-tool
demo that runs **entirely in the browser** and deploys as static files to GitHub
Pages. There is no backend, no Node server, and no `/api` route.

The engine is the original `dataset-learning-v2` APO loop: a student answers
CSV rows, a grader scores them, blind diagnostician/rewriter agents learn a
numbered taxonomy from the wrong rows, and a repair-based gate decides whether
each candidate taxonomy is accepted. The rubric is visible only to the grader.

> For the algorithm in detail, see
> [`src/dataset-learning-v2/CONTRACT-V3.md`](src/dataset-learning-v2/CONTRACT-V3.md)
> and [`docs/dataset-learning-spec.md`](docs/dataset-learning-spec.md). The loop
> itself is in `src/dataset-learning-v2/engine.js` and the agents in
> `agents.js` / `prompts.js`.

---

## Quick start

Requires **Node.js ≥ 22** (only for the local dev server / CLI; the deployed
app is static).

```bash
npm install                # root: dotenv, for the optional CLI
npm --prefix web install   # React + Vite + sql.js
npm run dev                # Vite on http://localhost:5173
```

Open **http://localhost:5173** and paste an **OpenRouter API key** into the field
at the top of the left panel. Then either bring your own CSV or use a built-in
preset:

1. Under **Quick start**, click either the **FrontierScience** or
   **ResearchRubrics** preset button. The preset creates a ready-to-run demo
   project, fills the whole form, and uploads the matching CSV.
2. Press **Start 2 epochs** when you are ready. The preset does **NOT** start
   the run.

There is no second terminal and no `node src/index.js --serve`.

---

## How the static build works

Two environment-specific modules are swapped at build time by a small Vite
plugin (`web/vite.config.js`):

| Node CLI | Browser build | What changes |
|---|---|---|
| `src/dataset-learning-v2/db.js` | `web/src/engine/db.browser.js` | `node:sqlite` + a `.db` file → **sql.js** (SQLite WASM) + **IndexedDB** |
| `src/dataset-learning-v2/llm.js` | `web/src/engine/llm.browser.js` | `process.env` / `.env` → **localStorage** (BYOK) |

Everything else — `engine.js`, `agents.js`, `metrics.js`, `prompts.js`,
`schema.js` — is shared byte-for-byte with the Node CLI. The old HTTP handlers
(`http.js`) are replaced by `web/src/api.js`, which calls the engine in-process.

```
Browser
  React page (DatasetLearningV2.jsx)
        │
        ▼
  web/src/api.js  ── same response shapes as the old HTTP API
        │
        ▼
  engine.js ──→ agents.js ──→ llm.browser.js ──→ OpenRouter (direct fetch)
        │
        ▼
  db.browser.js ──→ sql.js WASM ──→ IndexedDB (persists across reloads)
```

### BYOK (bring your own key)

A static site cannot hide a server-side secret, so this demo asks each user for
their own OpenRouter key. It is stored in `localStorage` under
`procept-foundry.openrouter-key` and sent only to the configured base URL
(OpenRouter by default). Use a limited key; anyone with access to the browser
profile can read it. OpenRouter allows browser CORS requests, so no proxy is
needed.

The model and base URL can also be overridden in `localStorage` via the helpers
exported from `web/src/api.js` (`setModel`, `setBaseUrl`), but the UI only
exposes the key.

### Persistence

Projects, rows, epochs, taxonomy versions, row history, and logs live in the
SQLite database exported to IndexedDB. They survive page reloads in that
browser. Data is per-browser — there is no shared state. To reset everything,
clear site data for the page.

A run that is mid-epoch when the tab closes stops; completed epochs are already
persisted, so starting again continues from the next epoch number.

---

## Build & deploy to GitHub Pages

```bash
npm run build            # emits web/dist
npm run preview          # optional local check of the production build
```

`vite.config.js` sets `base: './'`, so the same `web/dist` works at
`https://<user>.github.io/<repo>/` or at a domain root.

The build also copies `data/` into `web/dist/data/`, so GitHub Pages serves the
bundled sample CSVs statically and the **FrontierScience** / **ResearchRubrics**
preset buttons work on the deployed site. User-uploaded CSVs persist only in
that browser's IndexedDB: they are never written back to Pages or shared with
other visitors.

A GitHub Actions workflow is included at
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml). Push the repo to
GitHub, then set **Settings → Pages → Source: GitHub Actions**. Every push to
`main` builds and deploys `web/dist`.

You can also deploy manually by publishing the contents of `web/dist` to any
static host (Pages, Netlify, S3, nginx).

---

## Node CLI (for developers)

The original CLI experiment scripts are preserved and still use
`node:sqlite` (Node ≥ 22). They work from a fresh clone with **no path
editing**: each runner defaults to a small dataset bundled in `data/`.

```bash
cp .env.example .env
# edit .env: OPENROUTER_API_KEY=sk-or-v1-...   (the only required value)

npm run smoke               # zero data setup: built-in 4-row CSV, 2 epochs
npm run frontier            # 5 epochs over data/frontier-sample.csv
npm run research            # 2 epochs over data/research-sample.csv
npm run research:sample     # 5 epochs over data/research-with-samples.csv
```

To run against your own data, set `DL_CSV_PATH` (or the other overrides below).
Relative paths resolve from the directory you run the command in.

| Variable | Used by | Default |
|---|---|---|
| `DL_DB_PATH` | all | `./dataset-learning-v2.db` in the current directory |
| `DL_CSV_PATH` | frontier / research / research-sample | the matching `data/*-sample.csv` |
| `DL_JSON_PATH` | generate-sample-answers | `data/sample-rows.jsonl` |
| `DL_OUT_PATH` | generate-sample-answers | `./sample-answers.generated.jsonl` |

`npm run smoke` makes real LLM calls and therefore needs
`OPENROUTER_API_KEY`; it deletes and recreates its SQLite file on each run.

The CLI and the browser build share the algorithm files. If you change
`engine.js`, `agents.js`, `metrics.js`, or `prompts.js`, both get the change.
If you change the schema, update `schema.js` (shared) and, if you touch the
driver-specific code, both `db.js` and `web/src/engine/db.browser.js`.

---

## Code rubric mode (perovskite structures)

The loop has a third grading mode, `rubric_mode = 'code'`: a program scores the
answer instead of an LLM grader, and each rubric criterion is one of the
program's check groups. Score and total feed the same gate; the per-criterion
deductions and the failing checks' messages are the **dock** the rewriter learns
from (`showDockToRewriter`), so the taxonomy learns which groups it keeps
failing. The shared engine stays environment agnostic: `code-grader.js` is a
registry, and the Node CLI registers a grader (`perovskite-grader.js`).
Browser projects cannot use it (no subprocess), so the web UI does not offer it.

The bundled grader wraps `sft_data/checker.py` for n = 1 <100> 2D hybrid
perovskites. The model writes a VASP 5 POSCAR for a spacer SMILES + B + X, and
the checker's groups are the rubric (weights = the checker's reward weights):
`file` (gate), `chemistry` 30, `framework` 25, `inorganic` 15, `molecular` 10,
`sterics` 10, `packing` 10.

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
npm test                    # unit tests + the real checker on gold/bad structures, no LLM
npm run perovskite:csv      # data/perovskite-sft.csv (train+validation inputs), perovskite-test.csv
ANTHROPIC_API_KEY=... npm run perovskite   # DL_ROWS=60 DL_EPOCHS=3 by default
```

`run-perovskite.js` uses `claude-sonnet-5-5` for every agent through Anthropic's
OpenAI-compatible endpoint (`LLM_TEMPERATURE=none` because that model rejects
`temperature`). The 33 prompts in `data/perovskite-test.csv` are held out of the
run as a final evaluation set.

## Project layout

```
procept-foundry-demo/
├─ src/dataset-learning-v2/
│  ├─ engine.js              the epoch loop / gate / restart logic (shared)
│  ├─ agents.js              student, grader, diagnostician, rewriter, meta (shared)
│  ├─ metrics.js             accuracy, repairs/regressions, gate (shared)
│  ├─ prompts.js             every prompt template (shared)
│  ├─ schema.js              SQLite DDL (shared)
│  ├─ db.js                  Node data layer (node:sqlite)
│  ├─ llm.js                 Node OpenRouter client (dotenv)
│  ├─ http.js                legacy Node API handlers (not used by the web build)
│  ├─ smoke-test.js          CLI sanity run
│  ├─ run-frontier.js        CLI benchmark runner
│  ├─ run-research*.js       CLI research runners
│  ├─ generate-sample-answers.js
│  └─ cli-paths.js           portable CLI path/env resolution + bundled data
├─ data/                     small sample datasets for the CLI runners
├─ web/
│  ├─ src/engine/
│  │  ├─ db.browser.js       browser data layer (sql.js + IndexedDB)
│  │  └─ llm.browser.js      browser OpenRouter client (localStorage BYOK)
│  ├─ src/pages/DatasetLearningV2.jsx   the UI (unchanged flow)
│  ├─ src/api.js             browser client adapter (replaces http.js)
│  ├─ src/App.jsx            single-tool shell, no router/sidebar
│  └─ vite.config.js         React + browser-adapter plugin + base './'
├─ docs/dataset-learning-spec.md
└─ .github/workflows/deploy.yml
```

---

## Notes / limitations

- **Per-browser data.** No accounts, no server, no synchronization.
- **Tab close stops an in-flight epoch.** Completed epochs persist.
- **The key is in the browser.** BYOK is the price of a purely static build.
- **The old Node server is gone.** `http.js` is kept for reference; the web
  app does not import it.
- **Cost.** Each user's LLM calls are billed to their own OpenRouter key.

## Claude Code notes

- `npm run dev` (root) → Vite dev server only. No backend terminal.
- `npm run build` → `web/dist`; verify with `npm run preview`.
- The browser/Node split is the Vite plugin in `web/vite.config.js`; do not add
  `node:*` imports to the shared engine modules.
- The UI's API key field is in `web/src/pages/DatasetLearningV2.jsx`; the
  storage helpers are in `web/src/engine/llm.browser.js`.
- CLI smoke check: `node --check` every touched `.js`, then `npm run build`.
