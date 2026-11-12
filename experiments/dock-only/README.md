# Dock-only ResearchRubrics experiment

A rerun of the dataset-learning-v2 `research-sample` experiment with two
changes:

1. **No sample answers** — `sample_answer_column = null`.
2. **The rewriter sees the rubric dock** (criterion, points deducted, reason)
   for wrong rows, but **not** the full rubric and **not** a sample answer.

Everything else matches the existing v2 research experiment: same 101-row
Scale AI ResearchRubrics CSV, same system prompt and output format, same
student/grader model and parameters, 5 epochs, 20% holdout, edit budget 3.

## Information boundary

| Agent | Sees | Does not see |
|---|---|---|
| Student | prompt + taxonomy + output format | rubric, dock, sample answer |
| Grader | question + student answer + full rubric | — |
| Diagnostician | wrong row id + problem + student answer | score, dock, rubric, sample answer |
| Rewriter | wrong rows + score + **rubric dock** + root causes | full rubric, sample answer, scorecards |
| Meta | taxonomy + holdout metrics | rubric |

This mirrors the RRSI proposer's semi-blind signal (dock only), moved into the
v2 taxonomy-learning loop. The dock is rendered as:

```
rubric dock:
  - Criterion name (-2): reason the answer lost points
```

## Run

From the repo root (paid LLM calls):

```bash
OPENROUTER_API_KEY=sk-or-... node experiments/dock-only/run.js
```

Or put `OPENROUTER_API_KEY=` in the repo-root `.env` and run from the repo
root. The shared `src/dataset-learning-v2/llm.js` loads it.

Optional DB path:

```bash
DL_DB_PATH=/tmp/dock-only.db node experiments/dock-only/run.js
```

Default DB: `/tmp/procept-dock-only.db` (deleted at the start of each run).

The script prints per-epoch status/metrics and the final accepted taxonomy.

## Data

`data/research-rubrics.csv` is a byte-identical copy of
`/Users/silibama/Documents/dreambox/researchrubricstestdata/processed_data.csv`
(101 rows, columns `prompt,rubrics,domain,sample_id`). The upload uses the same
deterministic split as the baseline, so the holdout source indices are:

```
2, 11, 17, 21, 24, 37, 42, 44, 45, 48, 56, 67, 73, 75, 76, 84, 89, 93, 97, 98
```

## Implementation notes

- `engine.js` `runAll(projectId, epochs, { showDockToRewriter: true })`
  threads the option into `runEpoch`.
- `runEpoch` adds `dock: grade.dock` to each evaluated row, but only passes the
  dock into the rewriter when the option is true; otherwise it projects the
  same fields as before.
- `agents.js` `rewrite({ ..., showDock })` and `prompts.js`
  `buildProposerSystemPrompt(showDock)` /
  `buildProposerUserContent({ ..., showDock })` /
  `buildWrongRowsText` implement the boundary.
- With `showDock` false, the prompts are byte-identical to the previous
  behavior (verified against the original `dreambox2` prompts).
