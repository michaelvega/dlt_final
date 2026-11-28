# CLAUDE.md

## What this repository is

A static, single-page demo of the **dataset-learning-v2** automated prompt
optimization (APO) loop from Procept Foundry. The browser agent and synthetic
data tools have been removed. There is **no backend**: the engine runs in the
browser against a WASM SQLite database persisted to IndexedDB, and LLM calls go
directly from the browser to OpenRouter using the user's own key (BYOK).

## Commands

```bash
npm install                 # root: dotenv for the optional CLI
npm --prefix web install    # web: React, Vite, sql.js
npm run dev                 # Vite dev server on :5173 — no backend terminal
npm run build               # static build -> web/dist
npm run preview             # serve the production build locally

npm run smoke               # Node CLI sanity run (needs OPENROUTER_API_KEY)
npm run frontier            # Node CLI experiment (needs DL_CSV_PATH)
npm run research            # Node CLI experiment (needs DL_CSV_PATH)
npm run research:sample     # Node CLI experiment (needs DL_CSV_PATH)
```

## Architecture

- `src/dataset-learning-v2/engine.js` — epoch loop, sampling, candidate
  construction, gate, restart. Shared by browser and CLI.
- `agents.js`, `metrics.js`, `prompts.js`, `schema.js` — shared, environment
  agnostic. Do not import `node:*` or browser globals here.
- `db.js` — Node data layer (`node:sqlite`).
- `web/src/engine/db.browser.js` — browser data layer (`sql.js` WASM +
  IndexedDB). It is a copy of the query layer with a different driver; keep it
  in sync with `db.js` when changing exported queries.
- `llm.js` — Node OpenRouter client (reads `.env` via dotenv).
- `web/src/engine/llm.browser.js` — browser OpenRouter client (key/model/base
  URL in `localStorage`, keys under `procept-foundry.*`).
- `http.js` — legacy Node API handlers; not imported by the web app.
- `web/src/api.js` — browser adapter replacing `http.js`; keeps the response
  shapes the React page expects.
- `web/vite.config.js` — swaps `./db.js` → `web/src/engine/db.browser.js` and
  `./llm.js` → `web/src/engine/llm.browser.js` for imports originating in the
  engine directory. `base: './'` makes the build work at any GitHub Pages path.
- `data/` — sample CSVs shared by the CLI and the web demo. The Vite
  `sampleDataPlugin` serves `/data/*` in dev and copies the folder into
  `web/dist/data/` at build time. The Quick start **FrontierScience** and
  **ResearchRubrics** preset buttons fetch those files: each preset creates a
  demo project, fills the project form, and uploads the matching sample CSV,
  leaving **Start** to the user.

The UI is `web/src/pages/DatasetLearningV2.jsx`; the shell (`App.jsx`) is a
single page with no router and no sidebar.

## Editing rules

- Do **not** reintroduce a Node server, `/api` routes, Express, or a proxy.
- Do **not** put a secret in the bundle; the demo is BYOK by design.
- Algorithm changes belong in the shared engine files so the CLI and the web
  build stay identical.
- Schema changes go in `schema.js`; driver-specific changes go in both
  `db.js` and `web/src/engine/db.browser.js`.
- The `http.js` file is reference-only. New browser behavior belongs in
  `web/src/api.js`.
- Sample datasets live in `data/`; the build copies them automatically. Do not
  add a second copy under `web/public/`.

## Rule programs (Python tools for the student)

- A taxonomy rule may carry `program: {name, description, code, tests}` (stored
  inside `rules_json`; no schema change). The rewriter attaches one to an
  append/edit/combine; `programs.js#developProgram` runs the tests and the
  `fixProgram` agent repairs the code (tests are never changed) until they pass,
  up to `DL_PROGRAM_ATTEMPTS` runs; a program that never passes drops its edit.
- The student sees rules with programs as tools and calls them with
  `{"tool_call":{"name","args"}}` (text protocol, up to
  `DL_STUDENT_MAX_TOOL_CALLS`). A tool it runs counts as citing its rule.
- `programs.js` is environment agnostic (a runner registry). `py-programs.js`
  (Node only) registers the runner: `py/program_harness.py` in a fresh temp dir
  under macOS `sandbox-exec` (no network, no writes outside the temp dir).
  No runner (browser) or `DL_PROGRAMS=0` = plain dreambox2 behaviour.
- The meta agent cannot attach programs. Gate, sampling and restarts are
  unchanged from dreambox2.

## Code rubric mode and `sft_data/`

- `rubric_mode = 'code'` is graded by a registered program, not an LLM
  (`code-grader.js`, shared and environment agnostic). `perovskite-grader.js`
  (Node only) registers the checker in `sft_data/checker.py` through
  `py/checker_worker.py`. Do not import `node:*` into `code-grader.js`.
- Keep `PEROVSKITE_RUBRIC` weights equal to `REWARD_WEIGHTS` in `checker.py`
  (`npm test` asserts it). `sft_data/` and `agent/` are the SFT work; do not edit
  `checker.py` to make a run score higher.
- `npm test` runs offline; integration tests skip if `.venv` lacks rdkit/pymatgen.

## Verification

```bash
node --check src/dataset-learning-v2/<file>.js   # touched Node files
npm run build                                     # catches import/bundling errors
ls web/dist/data                                  # sample CSVs must be present
npm run preview                                   # optional manual check
```

The browser data layer loads asynchronously: any new API entry point must
`await initDb()` before calling `db.*`. The page already does this through
`web/src/api.js`.
