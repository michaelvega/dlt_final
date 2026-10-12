# Procept Foundry

A dark-terminal dashboard of three AI tools, built on a shared Node backend + React/Vite frontend:

| # | Tab | What it does | Backend |
|---|---|---|---|
| 01 | **Agent** | Browser agent — launch a task, watch it drive a real browser, inspect runs + a global taxonomy | `src/index.js` + `runner.js` + `browser-env.js` |
| 02 | **Dataset Learning** | Automated prompt optimization / unsupervised taxonomy learning (the APO loop) | `src/dataset-learning-v2/` |
| 03 | **Synthetic Data** | Synthetic DM-conversation generation (taxonomy → strategies → generation → decontamination) | `src/synthetic-data/` |

---

## 1. Prerequisites

- **Node.js ≥ 22** (uses the built-in `node:sqlite` — no native deps)
- A browser (the Agent drives Chrome/Playwright)
- API keys (see §2)

---

## 2. Environment / keys

The backend reads keys from a `.env` in the repo root (it also loads `../.env` and `../../.env`). Keys are read at boot; restart the server after changing them.

| Variable | Needed by | Required? | Default |
|---|---|---|---|
| `MINIMAX_API_KEY` | **Agent** (browser agent, `src/llm.js`) | Only to run Agent tasks | — |
| `OPENROUTER_API_KEY` | **Dataset Learning** + **Synthetic Data** | Required for these two tools | `sk-or-v1-…` |
| `LLM_MODEL` | Dataset Learning / Synthetic Data | Optional | `qwen/qwen3.8-flash` |
| `LLM_BASE_URL` | Dataset Learning / Synthetic Data | Optional | `https://openrouter.ai/api/v1` |
| `RETRODICT_MODEL` | Agent | Optional | `minimax-m3` |

The backend **does not crash** if a key is missing — it boots, and only errors (with a clear message) when you try to use the feature that needs the missing key.

---

## 3. Quick start

```bash
cd ~/Documents/dreambox2

# one-time (frontend deps + backend deps)
cd web && npm install && cd ..
npm install

# terminal 1 — backend (port 8080)
node src/index.js --serve

# terminal 2 — frontend (port 5173)
cd web && npm run dev
```

Open **http://localhost:5173**. You should see a dark sidebar: `Procept` / `FOUNDRY`, then `01 Agent`, `02 Dataset Learning`, `03 Synthetic Data`.

> The Vite dev server proxies `/api`, `/runs`, `/runs-index.json`, and `/TAXONOMY.md` to the backend on `:8080` — you don't configure anything.

---

## 4. Architecture

```
dreambox2/
  src/
    index.js              entry — CLI browser agent + `--serve` API server (static + /api)
    monitor-server.js     /api/run, /api/status, /api/stream (SSE), /api/answer, DELETE /api/runs/:dir
    browser-env.js        Playwright browser wrapper (real Chrome profile → bundled Chromium fallback)
    runner.js             the agent loop (plan → act → ARIA snapshot → expect → escalate)
    llm.js                browser-agent LLM client (MiniMax) + tool-use loop
    prompts.js, dashboard.js, plan-parser.js, log-writer.js, vision.js, experiment.js
    dataset-learning-v2/  the APO loop (agents.js, engine.js, db.js, metrics.js, prompts.js, llm.js, http.js)
    synthetic-data/       Simula port (pipeline.js, taxonomy.js, formulate.js, generate.js, labelSafes.js, decontam.js, http.js)
  web/
    src/App.jsx           3-tab sidebar nav
    src/theme.css         dark-terminal theme (tokens at top)
    src/api.js            every backend call (single source of truth)
    src/pages/Agent.jsx          merged launcher + runs + taxonomy + run dashboard
    src/pages/RunDashboard.jsx   live per-run view (inline in Agent)
    src/pages/DatasetLearningV2.jsx
    src/pages/SyntheticData.jsx
    src/components/       Panel, Stat, Badge, ChatSidebar
  TAXONOMY.md             the global taxonomy (rule→episode couplets) that survives all runs
  rlm/                    recursive-long-file reader used by the agent (rlm_query tool)
```

### API surface (what the frontend calls)

- **Agent**: `GET /runs-index.json`, `GET /runs/:dir/{metrics.json,logs/log.txt,logs/transcript.jsonl,playbook.md,question.txt}`, `POST /api/run`, `GET /api/status`, `GET /api/stream`, `POST /api/answer`, `DELETE /api/runs/:dir`, `GET /TAXONOMY.md`
- **Dataset Learning**: `GET/POST /api/dataset-learning-v2/projects`, `POST …/upload`, `POST …/configure`, `POST …/start`, `GET …/{id}`
- **Synthetic Data**: `GET /api/synthetic/runs`, `POST /api/synthetic/create`, `POST …/propose-factors`, `POST …/approve-factors`, `GET …/progress`, `GET …/preview`, `GET …/download`, `POST …/stop`, `POST …/resume`, `PATCH`/`DELETE …/runs/:name`

---

## 5. Using each tool

### 5.1 Agent (browser agent)

1. Type a task in the **Task** box (e.g. *"go to my Google Drive and summarize Lab5 (slides)"*).
2. Optional flags: **headless**, **cap** (max actions), **$cap** (max USD).
3. Click **Launch** (or press Enter). It waits for the run directory to appear, then jumps to it.
4. The run dashboard has two tabs:
   - **Live** — browser screenshot, the action log (`[step] action expect: "…" ✓/✗`), the playbook, and a **side chat** that mirrors the agent's stdout and lets you answer the agent's `ask_user` questions.
   - **Advanced Diagnostics** — ARIA snapshot, page stream / navigation history, agent thoughts, per-run playbook, `log.txt`.
5. **Runs** (left rail) lists every run — click to reopen, ✕ to delete.
6. **Taxonomy** (collapsible, bottom of the rail) shows `TAXONOMY.md`, the global rule→episode couplets that persist across runs.

> The Agent needs `MINIMAX_API_KEY`. Without it the backend still boots, but launching a task throws a clear `MINIMAX_API_KEY is not set` error.

### 5.2 Dataset Learning (the APO loop)

This is the "learn a taxonomy from wrong answers" engine. The grader is the **only** agent that sees the rubric; everything else works from score feedback.

1. **Create a project** — pick a title, write a **system prompt** (templated: `{{column}}` placeholders are substituted per row, e.g. `{{problem}}`, `{{taxonomy}}`), and an **output format** (a self-describing JSON).
2. Choose **open-ended** (rubric-graded) or **closed** (golden-answer column):
   - open-ended → **rubric mode** `per_row` (a column holds each row's rubric) or `global` (one rubric JSON); set the **rubric column**.
   - closed → set the **golden answer column**.
3. Set **holdout % / edit budget / meta new / meta edits / min citations**.
4. **Upload a CSV** (drag-drop or paste; multi-line quoted fields are handled).
5. **Start N epochs**, then watch the right pane:
   - **Accuracy across epochs** (SVG line chart),
   - **Taxonomy** — the rules learned so far,
   - **Row history** — per-row score/citations/diagnosis across epochs,
   - **Epoch + meta changes** — the meta overseer's reasoning and edits,
   - **Live log** — streaming per-epoch output.

**CLI experiment runners** (no UI, direct to the engine) live in `src/dataset-learning-v2/`:

```bash
node src/dataset-learning-v2/smoke-test.js      # tiny end-to-end sanity run
node src/dataset-learning-v2/run-frontier.js    # the frontier-science benchmark (60 rows)
node src/dataset-learning-v2/run-research.js    # the research-rubric dataset (101 rows)
node src/dataset-learning-v2/run-research-sample.js
```

### 5.3 Synthetic Data

1. **New run** — name it, pick a **mode**:
   - **Extend a category** — grow one value of one column (needs a **category column** + **category value**).
   - **Free form** — infer factors from the whole dataset and expand representatively.
2. Set **# samples** and optional **seed factors** (comma-separated).
3. Paste a **seed dataset CSV** (a text column; for extend mode, also the category column).
4. **Create** → **Propose factors** (AI proposes the taxonomy) → review/check the factors → **Approve & run**.
5. Watch it move through phases: `building_taxonomy → formulating_strategies → generating → decontamination → done`.
6. **Preview generated data** / **Download CSV**. Stop, resume, rename, and delete are all on the run panel.

---

## 6. Onboarding (fresh machine / fresh clone)

```bash
# 1. check Node
node -v          # needs ≥ 22

# 2. get the code + deps
cd ~/Documents/dreambox2
npm install
cd web && npm install && cd ..

# 3. keys — create a .env with the vars from §2, e.g.:
echo 'MINIMAX_API_KEY=sk-...' >> .env
echo 'OPENROUTER_API_KEY=sk-or-v1-...' >> .env
#   (or copy an existing one:  cp ~/Documents/dreambox/.env ./.env)

# 4. boot
node src/index.js --serve          # terminal 1
cd web && npm run dev              # terminal 2

# 5. verify the backend is up
curl -s localhost:8080/api/status            # → {"running":false,...}
curl -s localhost:8080/api/dataset-learning-v2/projects
curl -s localhost:8080/api/synthetic/runs
```

---

## 7. Walking a user through (guided tour)

Run this order — it introduces each tool from zero-risk to live-browser:

1. **Boot** (§3), open `localhost:5173`. Point at the sidebar: *"Procept Foundry — three tools."*
2. **Synthetic Data** first (no MiniMax key needed): New run → name it `demo` → mode **Free form** → seed factor `register` → Create → **Propose factors** (watch it propose a taxonomy) → **Approve & run** → watch the phase ticker → **Preview** → **Download CSV**.
3. **Dataset Learning** next: Create project → system prompt `Answer the question. Question: {{problem}}` → open-ended → `per_row` rubric → rubric column `answer` → paste a small CSV (`problem,answer`) → **Start 2 epochs** → watch the accuracy chart + taxonomy + live log.
4. **Agent** last (needs `MINIMAX_API_KEY`): type *"search Google for the Procept Foundry homepage and summarize it"* → **Launch** → watch the Live tab (screenshot + action log) → answer the agent's question in the side chat if it asks.

---

## 8. Debugging / gotchas

- **`EADDRINUSE` (port 8080 already in use)** — a stale server is running:
  ```bash
  lsof -ti:8080 | xargs kill -9
  ```
- **`MINIMAX_API_KEY is not set`** — the Agent needs the key; add it to `.env` and restart (Dataset Learning + Synthetic Data don't need it).
- **`Missing credentials` / `OpenAIError`** — legacy crash at import; fixed (the client is lazy-initialized). If you ever see it, you're on an old copy — update `src/llm.js`.
- **429 / "temporarily rate-limited upstream"** — the OpenRouter shared pool is saturated; the engine retries with backoff. Wait, or switch `LLM_MODEL`.
- **403 "Key limit exceeded (daily limit)"** — per-key daily cap on OpenRouter; raise the key's spending limit or wait.
- **`ExperimentalWarning: SQLite`** — harmless (`node:sqlite` is flagged as experimental in Node 22).
- **CSV with embedded newlines** (LaTeX/`[asy]` blocks, transcripts) — the upload parser handles multi-line quoted fields; if preview shows garbage row counts, re-upload through the current parser.
- **Frontend proxy errors (`ECONNRESET` / `EPIPE` on `/api`)** — the backend is running stale code or is down; restart `node src/index.js --serve`.

---

## 9. Claude Code skill (for operating this repo)

A Claude Code session dropped into `dreambox2` should know:

1. **Don't run the browser unless asked** — `--serve` is the safe default. The CLI form (`node src/index.js "task"`) launches Playwright + a real Chrome profile.
2. **Keys are lazy** — `src/llm.js` (Agent) and `src/dataset-learning-v2/llm.js` (OpenRouter) both lazy-init; the server boots keyless. Only the feature that needs a key errors.
3. **Backend routing** — every `/api/*` handler is a pure function `(req, res, urlPath) => boolean` chained in `src/index.js` (`handleApi` → `handleDatasetLearningV2Api` → `handleSyntheticApi`). Add a feature = write a handler + add it to that chain + add its Vite proxy path.
4. **The frontend is class-driven** — `theme.css` styles semantic classes (`.panel`, `.btn`, `.badge`, `.dl-*`, `.terminal`, …). Design changes are CSS-only; don't rename classes without updating both `theme.css` and the JSX.
5. **The v2 engine is the "real" APO** — `src/dataset-learning/`, `diagnose-rewrite/`, and `rrsi/` were removed. The surviving loop is `dataset-learning-v2/` (grader-only rubric access, blind diagnostician, dataset-wide rewrite, meta overseer, train-metric gate).
6. **LLM transport is one choke point per module** — `dataset-learning-v2/llm.js` (OpenRouter) and `synthetic-data/llm.js` (delegates to v2's client). Swap models/endpoints there, not in call sites.
7. **Verification loop** — after any change: `cd web && npm run build` (catches JSX/import errors) + `node --check` each touched `src/*.js` + boot `node src/index.js --serve` and curl `/api/status`.
8. **`node:sqlite`** — DBs (`dataset-learning-v2.db`) are created on first use; delete them to reset state (they're gitignored).
