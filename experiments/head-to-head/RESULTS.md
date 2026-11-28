# ResearchRubrics head-to-head — v2 dock-only vs RRSI

Run date: 2026-10-18
Model: `google/gemini-2.5-flash-lite`
Dataset: the 101-row Scale ResearchRubrics CSV, no sample answers
Holdout: the same 20 source indices for both arms —
`[2,11,17,21,24,37,42,44,45,48,56,67,73,75,76,84,89,93,97,98]`
Metric: `clamp(grader raw points, 0, positive-weight sum) / positive-weight sum`.
The grader-reported total is not trusted.

## Setup

- **v2**: taxonomy APO, dock shown to the rewriter, no sample answers, 5 epochs.
  Epochs 1–4 ran at `LLM_MAX_TOKENS=32768` / `DL_CONCURRENCY=15`.
  Epoch 5 was resumed after a context-length failure at
  `LLM_MAX_TOKENS=8192` / `DL_CONCURRENCY=2` to fit the remaining credit.
- **RRSI**: harness APO, T=5, k=1, 10× cost ridge
  (`beta0=0.2`, `beta1=10.0`), baseline harness instruction
  "Answer the question accurately and completely." and template
  `{"answer":"...","explanation":"..."}`.
  Ran concurrently at `RRSI_CONCURRENCY=40`; all 20 rows × 2 candidates in flight.
  5 rounds completed in 261.9s with zero retries/429s.

## v2 (h2h-v2)

| epoch | status | true holdout mean | fully correct | union metric | repairs | regressions | rules |
|---|---|---|---|---|---|---|---|
| 1 | accepted | 0.426837 | 2/20 | 0.409046 | 8 | 6 | 3 |
| 2 | accepted | 0.423753 | 0/20 | 0.399700 | 14 | 13 | 5 |
| 3 | accepted | 0.478833 | 0/20 | 0.434131 | 15 | 10 | 8 |
| 4 | accepted | **0.549203** | 4/20 | 0.437371 | 20 | 10 | 8 |
| 5 | accepted | 0.511337 | 2/20 | 0.457998 | 14 | 15 | 10 |

- Final accepted taxonomy: **epoch 5, 10 rules**
- Final accepted true holdout: **0.511337**
- Best observed true holdout: **0.549203** (epoch 4)
- Accepted epochs: 5/5

## RRSI (h2h-rrsi-concurrent)

| round | accepted | true holdout mean | dS | accepted edits |
|---|---|---|---|---|
| 0 | no | 0.487014 | 0.000000 | 0/2 |
| 1 | yes | **0.513846** | +0.026832 | 1/2 |
| 2 | no | 0.513846 | 0.000000 | 0/2 |
| 3 | no | 0.513846 | 0.000000 | 0/0 |
| 4 | no | 0.513846 | 0.000000 | 0/2 |

- Final/best round: **0.513846**
- Accepted rounds: 1/5; accepted edits: 1/8
- Final harness: instruction rewritten to a generic
  "comprehensive and structured analysis" directive; template unchanged.
- The t4 instruction would have scored **0.5503** (+0.0364) but the cost ridge
  rejected it: `dC=0.667 > beta0 + beta1*dS = 0.564`.
- The t2 instruction (+0.0090) was below the k=1 noise floor `delta=0.010`.

## Comparison

| view | v2 | RRSI | delta (RRSI − v2) |
|---|---|---|---|
| final accepted / final round | 0.511337 | **0.513846** | **+0.002509** |
| best observed | **0.549203** | 0.513846 | −0.035357 |
| improvement over first evaluated round | +0.084500 (+19.8%) | +0.026832 (+5.5%) | — |

**No robust winner.** The final-accepted difference is +0.0025 on a 20-row
holdout — far inside noise. v2 has the higher peak (+0.0354 at epoch 4), while
RRSI is flat at 0.513846 for rounds 1–4 and improved less from its baseline.

## The important finding: the v2 gate accepted a holdout regression

Epoch 5 was accepted even though the true holdout fell from **0.549203 to
0.511337** (−0.037866). On the same 20 rows, epoch 5 was better on 8 rows and
worse on 12; the largest losses were source indices 73 (−0.831), 84 (−0.405),
98 (−0.327), 11 (−0.267), and 48 (−0.254). The gate accepted because:

- the union metric improved (0.437371 → 0.457998),
- `repairs=14 >= 2`, and
- the gate's own accuracy drop (0.0139) was under the 0.05 limit,

even though **regressions=15 outnumbered repairs=14** and the holdout-only mean
dropped. The gate optimizes the union of train + holdout, not the holdout. This
is the remaining metric/gate mismatch after the denominator fix: the true
holdout is the honest measure, and the final accepted v2 artifact is worse than
the best observed one.

The final v2 taxonomy also contains near-duplicate rules (6/9, 8/10, 5/11) and
stray numbering prefixes ("2.", "3."). RRSI's final instruction is generic and
its template never changed.

## Fixes exercised in this run

- **Rollback bug**: the rejection branch no longer un-accepts the baseline.
  Not exercised here because all 5 v2 epochs were accepted.
- **Metric denominator**: v2 and RRSI both use the positive-weight rubric sum;
  score is clamped and the grader-reported total is only a fallback. The unit
  test is `src/dataset-learning-v2/rubric-total.test.js`.
- **RRSI history accepted flag**: stable candidate ids; the t1 instruction is
  the sole `accepted:true` record (previously every record was false).
- **Context cap**: the epoch-5 diagnostician initially built a 1.38M-token
  prompt and got a 400. `buildWrongRowsText` now caps at 24 rows, 3,000 chars
  per problem/answer/sample, and 8 dock entries × 800 chars, with truncation
  notices. Worst-case test payload: ~135k tokens.
- **RRSI tab**: the browser port and tab were built for the demo, then removed
  from the app on follow-up request. The Node RRSI research code, this report,
  the head-to-head runner, and `experiments/dock-only/data/research-rubrics.csv`
  remain.

## Caveats

- Same dataset, model, holdout, and metric for both arms; the methods differ
  (taxonomy rules vs instruction/template harness).
- n=20 holdout rows; the per-row score range is 0–1, so the final +0.0025 is
  not statistically meaningful.
- v2 epoch 5 used 8k max output tokens and concurrency 2 (credit constraint)
  while epochs 1–4 used 32k / 15. The epoch-5 result is valid under the fixed
  metric but is not a perfectly matched fifth epoch.
- The RRSI 10× ridge is a relaxation of the paper defaults; the t4 candidate
  shows what the cost constraint blocked.
- The run exhausted the OpenRouter account balance: $35.00 total credits,
  $34.7598 used before the final resume, final balance **−$0.0086**. No further
  paid runs are possible without adding credits.

## Artifacts

- v2 DB: `/tmp/procept-h2h-v2.db`
- RRSI run: `src/rrsi/runs/h2h-rrsi-concurrent/` in
  `/Users/silibama/Documents/dreambox/retrodict-browser`
- Combined analysis: `node experiments/head-to-head/analyze.js` with
  `H2H_RRSI_RUN_NAME=h2h-rrsi-concurrent`
  (defaults to `/tmp/procept-h2h-v2.db`).
