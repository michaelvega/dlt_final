# Head-to-head: dataset-learning-v2 vs RRSI

One CLI that runs both methods on the **same 20-row holdout** with the **same
student/grader model**, then writes a comparison.

## Run (paid LLM calls)

From the repo root:

```bash
cd /Users/silibama/Documents/procept-foundry-demo
LLM_MODEL=google/gemini-2.5-flash-lite \
LLM_MAX_TOKENS=32768 \
node experiments/head-to-head/run.js
```

`OPENROUTER_API_KEY` must be in the environment or the repo-root `.env`.
The scripts never print or store it.

No-LLM preflight (parses the CSV, exercises the v2 upload/split path in a
throwaway DB, and imports the RRSI engine):

```bash
node experiments/head-to-head/run.js --check
```

Optional flags / env:

```text
--arm=both|v2|rrsi        run one arm only (default both)
--check                   preflight only; no LLM calls
H2H_CSV_PATH              default experiments/dock-only/data/research-rubrics.csv
H2H_OUT_DIR               default /tmp/procept-h2h
H2H_V2_DB                 default /tmp/procept-h2h-v2.db
H2H_RRSI_ENGINE           default /Users/silibama/Documents/dreambox/retrodict-browser/src/rrsi/engine.js
H2H_RRSI_RUNS_DIR         default <rrsi engine dir>/runs
```

## What runs

Both arms use the same holdout, selected by **source index** (0-based data-row
index in the CSV):

```text
2, 11, 17, 21, 24, 37, 42, 44, 45, 48, 56, 67, 73, 75, 76, 84, 89, 93, 97, 98
```

- **v2 arm**: fresh `/tmp/procept-h2h-v2.db`, project `h2h-v2`, no sample-answer
  column, `rubric_column=rubrics`, `open_ended=1`, `holdout_pct=0.2`,
  `edit_budget=3`. Uploads the CSV, seeds the taxonomy, then
  `runAll('h2h-v2', 5, {showDockToRewriter:true})`. The deterministic split is
  verified against the indices above before any paid call.
- **RRSI arm**: imports the RRSI engine, loads the same 20 rows with a local CSV
  parser (never `loadHoldout()`), and runs
  `engine.run(holdout, {T:5, k:1, beta0:0.2, beta1:10.0, name:'h2h-rrsi'})`.
  It writes only `src/rrsi/runs/h2h-rrsi/` and does not touch `default/` or
  `gemini-relaxed/`.

## Metric

For both arms the reported metric is the mean over the 20 holdout rows of:

```text
clamp(grader raw points, 0, trueTotal) / trueTotal
trueTotal = sum of POSITIVE rubric weights
```

The grader-reported `total` is not used when the rubric has positive weights;
it is only a fallback for a rubric with no usable weights. v2's
`rubric_score`/`rubric_total` are re-read from SQLite, and the denominator is
recomputed from each row's rubric JSON.

## Artifacts

```text
/tmp/procept-h2h/summary.json        per-v2-epoch and per-RRSI-round means,
                                     accepted counts, final artifacts, comparison
/tmp/procept-h2h/run.log             readable timestamped log
/tmp/procept-h2h/rrsi-run-meta.json  RRSI holdout index verification
/tmp/procept-h2h-v2.db               v2 SQLite DB (all epochs, row histories)
/Users/silibama/Documents/dreambox/retrodict-browser/src/rrsi/runs/h2h-rrsi/frontier.json
/Users/silibama/Documents/dreambox/retrodict-browser/src/rrsi/runs/h2h-rrsi/history.jsonl
```

Re-print the table from the artifacts (no LLM calls):

```bash
node experiments/head-to-head/analyze.js
```

`analyze.js` warns if the v2 or RRSI holdout source indices differ from the
shared list, if the two arms' `sample_id` rows differ, or if any stored
grader-reported total disagrees with the rubric's positive-weight sum.
