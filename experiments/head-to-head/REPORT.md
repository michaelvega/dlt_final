# ResearchRubrics head-to-head: v2 dock-only vs RRSI

**Date:** 2026-10-18  
**Model:** `google/gemini-2.5-flash-lite`  
**Dataset:** the 101-row Scale AI ResearchRubrics CSV (`prompt,rubrics,domain,sample_id`), no sample answers  
**Holdout:** the same 20 source indices for both arms  
`[2,11,17,21,24,37,42,44,45,48,56,67,73,75,76,84,89,93,97,98]`  
**Metric:** `clamp(grader raw points, 0, positive-weight sum) / positive-weight sum`  
The grader-reported total is not trusted; negative rubric weights are penalties and are excluded from the denominator.

---

## 1. TL;DR

- **Final accepted:** RRSI **0.513846** vs v2 **0.511337** — RRSI by **+0.002509**, which is inside the noise of a 20-row holdout.
- **Best observed:** v2 **0.549203** (epoch 4) vs RRSI **0.513846** — v2 by **+0.035357**.
- **No robust winner.** v2 has the higher peak and improved much more from its first epoch (+19.8% to final, +28.7% to best). RRSI is flatter and more stable: it reached 0.513846 at round 1 and stayed there for four rounds.
- **The v2 gate accepted a holdout regression.** Epoch 5 passed even though true holdout fell from 0.549203 to 0.511337; it was better on 8 of 20 rows and worse on 12, and regressions (15) outnumbered repairs (14). The gate is still optimizing the train+holdout union, not the holdout.
- **RRSI’s search did find a better harness.** The round-4 instruction candidate would have scored **0.550279** (above v2’s best), but the 10× cost ridge rejected it: `dC=0.667 > 0.2 + 10×0.036433 = 0.564`. The cost constraint, not the search, capped RRSI.
- **Cost/concurrency:** RRSI at concurrency 40 completed 5 rounds in 4m22s with zero retries. The account ran out of credit: $35.00 total, final balance **−$0.0086**.

---

## 2. Experiment design

Both arms used the same CSV, the same deterministic holdout split, the same model, and the same scoring function.

### v2 (dataset-learning-v2)

- Objective: learn a numbered taxonomy of rules.
- Student sees the system prompt, the taxonomy, the problem, and the output format.
- Grader sees the full per-row rubric.
- Diagnostician sees only the wrong-row `{row_id, problem, studentAnswer}` (capped; see §8).
- Rewriter sees the wrong rows, score, and the rubric **dock** (docked criteria, points, reasons); no sample answer.
- Each epoch: sample the pool, grade the train rows, diagnose the wrong rows, rewrite the taxonomy, evaluate the holdout, gate accept/reject.
- Gate: `repairs >= 2` and union metric drop `<= 0.05`.
- Rollback: a rejected candidate is discarded; the last accepted taxonomy stays accepted.
- 5 epochs, no sample answers, `edit_budget=3`.

### RRSI

- Objective: learn a harness `{instruction, template}`.
- Baseline instruction: `Answer the question accurately and completely.`
- Baseline template: `{"answer":"...","explanation":"..."}`
- Student sees the harness + prompt; grader sees the rubric; proposer sees failing rows + rubric dock.
- Each round: analyze → propose up to 2 candidates → deterministic screen → evaluate `k` trials → select.
- Selection:
  ```text
  dS = S' − S_t
  dC = (C' − C_t) / C_t
  if dS > delta:  dC <= beta0 + beta1*dS          # cost ridge
  else:           dS − 0.1*dC + 0.05*novelty > 0  # within-band
  floor:          S' >= SStar − delta
  ```
- `T=5`, `k=1`, `delta=0.010`, `beta0=0.2`, `beta1=10.0` (10× the paper defaults).
- No sample answers; no full rubric to the student.

### Why `k=1`

v2 evaluates each row once per epoch, so RRSI uses `k=1` for a like-for-like row-evaluation count. With `k=1` the engine uses the default noise floor `delta=0.010`; the earlier `gemini-relaxed` experiment used `k=2` and `delta=0.0848`.

---

## 3. Results

### v2 (h2h-v2)

| epoch | status | true holdout mean | fully correct | union metric | repairs | regressions | rules |
|---|---|---|---|---|---|---|---|
| 1 | accepted | 0.426837 | 2/20 | 0.409046 | 8 | 6 | 3 |
| 2 | accepted | 0.423753 | 0/20 | 0.399700 | 14 | 13 | 5 |
| 3 | accepted | 0.478833 | 0/20 | 0.434131 | 15 | 10 | 8 |
| 4 | accepted | **0.549203** | 4/20 | 0.437371 | 20 | 10 | 8 |
| 5 | accepted | 0.511337 | 2/20 | 0.457998 | 14 | 15 | 10 |

- Final accepted taxonomy: epoch 5, **10 rules**
- Final accepted true holdout: **0.511337**
- Best observed true holdout: **0.549203** (epoch 4)
- Accepted epochs: **5/5**

### RRSI (h2h-rrsi-concurrent)

| round | accepted | true holdout mean | dS | accepted edits |
|---|---|---|---|---|
| 0 | no | 0.487014 | 0.000000 | 0/2 |
| 1 | yes | **0.513846** | +0.026832 | 1/2 |
| 2 | no | 0.513846 | 0.000000 | 0/2 |
| 3 | no | 0.513846 | 0.000000 | 0/0 |
| 4 | no | 0.513846 | 0.000000 | 0/2 |

- Final/best round: **0.513846**
- Accepted rounds: **1/5**; accepted edits: **1/8**
- Final harness: instruction rewritten, template unchanged
- The accepted edit’s cost: +39.65%; score +0.026832

### Comparison

| view | v2 | RRSI | delta (RRSI − v2) |
|---|---|---|---|
| final accepted / final round | 0.511337 | **0.513846** | **+0.002509** |
| best observed | **0.549203** | 0.513846 | −0.035357 |
| improvement from first evaluated round | +0.084500 (+19.8%) | +0.026832 (+5.5%) | — |

The final-accepted difference is 0.25 percentage points on 20 rows. It is not a meaningful win.

---

## 4. RRSI: why no accepted edits after round 1

The selector has two branches. With `delta=0.010`, `beta0=0.2`, `beta1=10.0`:

| round | candidate | dS | dC | decision |
|---|---|---|---|---|
| 1 | instruction | +0.026832 | +0.3965 | **accepted** — ridge allows 0.4683 |
| 1 | both | −0.438443 | +0.1552 | rejected — within-band −0.404 |
| 2 | instruction | +0.009007 | +0.1642 | rejected — below δ; within-band **−0.0074** |
| 2 | both | −0.501335 | +0.0427 | rejected — within-band −0.456 |
| 3 | — | — | — | **no candidates evaluated (0/0)** |
| 4 | instruction | +0.036433 | **+0.6671** | rejected — ridge ceiling 0.5643 |
| 4 | template | −0.071877 | −0.0776 | rejected — within-band −0.014 |

### Round 2 — noise floor, with cost tipping the within-band

The instruction candidate gained **+0.009007**, just under `delta=0.010`. It therefore took the within-band branch:

```text
0.009007 − 0.1×0.164239 + 0.05×novelty = −0.007417   (novelty=0 for instruction)
```

The raw gain was positive; the 16.4% cost increase made the within-band score negative. If `delta` had been `0.009` or lower, the candidate would have taken the ridge branch, where `dC=0.164 < 0.290`, and been accepted. That would have raised RRSI to **0.522853**.

### Round 3 — no candidates

The history has no `t=3` records and the log reports `0/0` evaluated edits. The proposer/screen produced nothing to evaluate. This was not a selector rejection.

### Round 4 — the pure cost rejection

The instruction candidate scored **0.550279** — the best candidate RRSI saw. Its cost rose **66.71%**:

```text
allowed: 0.2 + 10×0.036433 = 0.564332
actual:  0.667107
```

The ridge missed it by 0.1028. To admit it with `beta0=0.2`, `beta1` would need to be at least **12.82** (a ~13× ridge). The template candidate at round 4 added an `evidence` object (`data_points`, `real_world…`) but scored `−0.0719`; it would have been rejected even with no cost constraint.

### What round 4 would have added if admitted

RRSI would have changed the **instruction only**; the template would have stayed `{"answer":"...","explanation":"..."}`. The full candidate text was not persisted — the engine stores only a 100-character truncated diff and the hypothesis. The hypothesis was:

> The instruction needs to be more explicit about requiring specific types of evidence, such as data points, real-world examples, and cited sources, to ensure comprehensive and accurate responses across all rubric criteria.

The diff truncated both sides to the same prefix, so the exact new wording is lost. An inferred gist (not verbatim):

```text
Provide a comprehensive and structured analysis of the specified topic. Begin by defining key terms and concepts. Then, detail applications, recent advancements, significant challenges, and current adoption trends. Ensure all sections are clearly delineated and logically connected. Support claims with specific data points, real-world examples, and cited sources, and ensure the response addresses every rubric criterion. Adhere strictly to the required output format specified in the template.
```

If admitted, the final harness would have been that instruction plus the unchanged template, at **0.550279** — about **+0.0011** over v2’s best 0.549203 and **+0.0389** over v2’s final accepted 0.511337.

---

## 5. v2: the gate accepted a holdout regression

Epoch 5 passed the gate even though the true holdout fell:

```text
epoch 4: 0.549203  (4/20 fully correct, 8 rules)
epoch 5: 0.511337  (2/20 fully correct, 10 rules)
change:  −0.037866
```

On the same 20 rows, epoch 5 was better on 8 and worse on 12:

| source index | epoch 4 | epoch 5 | change |
|---|---|---|---|
| 73 | 0.831 | 0.000 | **−0.831** |
| 84 | 0.797 | 0.392 | −0.405 |
| 98 | 1.000 | 0.673 | −0.327 |
| 11 | 0.833 | 0.567 | −0.267 |
| 48 | 0.746 | 0.493 | −0.254 |
| 17 | 0.000 | 0.510 | **+0.510** |
| 37 | 0.000 | 0.455 | +0.455 |
| 67 | 0.026 | 0.430 | +0.404 |
| 21 | 0.365 | 0.682 | +0.318 |
| 42 | 0.772 | 1.000 | +0.228 |

The gate saw a different picture:

- union metric improved **0.437371 → 0.457998**
- `repairs=14 >= 2`
- gate accuracy drop **0.0139 < 0.05**

But **regressions=15 outnumbered repairs=14**, and the holdout-only mean dropped. The gate does not require `repairs > regressions`, and it does not require the holdout to be non-decreasing. That is the remaining metric/gate mismatch after the denominator fix: the denominator is now honest, but the gate still optimizes the union of train + holdout.

### Final v2 taxonomy

The final accepted taxonomy is 10 rules, IDs [4]–[13]. Rules [1]–[3] were added in epoch 1 and deleted in epoch 4. The final set contains near-duplicates:

- [6] and [9] both require examples/data; [9] adds comparative tables.
- [8] and [10] both require a comparative framework.
- [5] and [11] both require technical-report detail.
- [7], [8], [10], and [11] carry stray “2.”/“3.” numbering prefixes.

Full texts are in Appendix A.

### v2 addition map

| epoch | added | removed | edited |
|---|---|---|---|
| 1 | [1], [2], [3] | — | — |
| 2 | [4], [5] | — | [3] |
| 3 | [6], [7], [8] | — | — |
| 4 | [9], [10], [11] | [1], [2], [3] | [5] |
| 5 | [12], [13] | — | [5], [6], [9] |

---

## 6. Qualitative comparison

**RRSI** produced a single, readable instruction:

> Provide a comprehensive and structured analysis of the specified topic. Begin by defining key terms and concepts. Then, detail applications, recent advancements, significant challenges, and current adoption trends. Ensure all sections are clearly delineated and logically connected. Adhere strictly to the required output format specified in the template.

It is generic, reusable, and cheap to inspect. It never changed the output template. The accepted edit was 1 of 8 evaluated candidates.

**v2** produced a 10-rule taxonomy with concrete domain guidance (technical reports, comparative analyses, citations, examples, scenario analysis, impact analysis). It is richer but redundant, and the final accepted version is worse on holdout than the epoch-4 version. The 10 rules are long and contain duplicated instructions; the taxonomy grew from 8 to 10 rules at the final epoch while holdout fell.

For a distribution/startup framing: RRSI is the more stable, cheaper-to-explain harness; v2 has the higher peak but needs a stricter gate to avoid accepting overfit taxonomies.

---

## 7. What was fixed

- **v2 rollback bug** — `src/dataset-learning-v2/engine.js` no longer calls `updateTaxonomyVersion(baselineVersionId, {accepted: 0})` on rejection. A rejected candidate is discarded; the latest accepted baseline stays accepted. This run did not exercise the rollback path because all five v2 epochs were accepted.
- **Metric denominator** — `src/dataset-learning-v2/agents.js` uses the rubric’s positive-weight sum as the denominator, clamps the score, and falls back to the grader-reported total only when no weights exist. `src/dataset-learning-v2/rubric-total.test.js` is the no-LLM test.
- **Node RRSI metric** — `src/rrsi/domain.js` uses `rubricTotal(row.rubrics)` first, then the grader total, with clamping.
- **RRSI history accepted flag** — `src/rrsi/engine.js` assigns a stable `candidate_id`; the history marks the winner by id. The accepted t1 instruction is the sole `accepted:true` record (previously every record was false).
- **Context cap** — the epoch-5 diagnostician initially built a **1,380,278-token** text prompt plus 32,768 output tokens, exceeding Gemini’s 1,048,576 limit. `buildWrongRowsText` now caps at 24 rows, 3,000 chars per problem/answer/sample, and 8 dock entries × 800 chars, with truncation/omission notices. Worst-case test payload: 539,692 chars (~135k tokens).
- **RRSI concurrency** — `RRSI_CONCURRENCY` env override added to `src/rrsi/domain.js`. At 40, all 20 rows × 2 candidates were in flight: 5 rounds in 261.9s, zero retries/429s. For a 20-row holdout with 2 candidates, 40 is effectively the row-level ceiling.
- **RRSI tab** — the browser port and tab were built for the demo and then removed from the app on follow-up request. The Node RRSI research code, the head-to-head runner, the run artifacts, and this report are unchanged.

---

## 8. Run incidents and budget

1. **v2 epoch 5 context failure.** The original run died at 05:09:08 with HTTP 400: 1,413,046 requested tokens vs a 1,048,576 limit. Epochs 1–4 were already accepted.
2. **RRSI duplicate attempt.** The sequential runner then tried its own RRSI arm and hit HTTP 402 `in_flight_budget_exhausted` at 05:10:26. That duplicate was discarded; the valid RRSI run is the concurrent `h2h-rrsi-concurrent` run.
3. **Resume.** The partial epoch-5 artifacts were deleted (not epochs 1–4), and epoch 5 was resumed with the capped prompts.
4. **402 on resume.** The first resume at `LLM_MAX_TOKENS=32768`, `DL_CONCURRENCY=8` still hit 402. A 1-token test call returned 200, confirming the key was valid.
5. **Low-budget resume.** Epoch 5 completed at `LLM_MAX_TOKENS=8192`, `DL_CONCURRENCY=2`. Caveat: epochs 1–4 used 32k/15, so epoch 5 is not a perfectly matched fifth epoch.
6. **Balance.** OpenRouter: $35.00 total credits, $34.7598 used before the final resume, final balance **−$0.0086**. The key’s own $15/day limit had $12.66 left, but the account balance is the binding constraint. The temporary env file was deleted; rotate the key because it was pasted in chat.

---

## 9. Limitations

- **n=20 holdout.** The per-row score range is 0–1; a +0.0025 final difference is not statistically meaningful.
- **Different method shapes.** v2 learns a taxonomy; RRSI learns an instruction/template. Same data/model/metric, different hypothesis class.
- **v2 epoch 5 settings.** 8k max output tokens and concurrency 2 vs 32k/15 for epochs 1–4.
- **RRSI noise floor.** `k=1` gives `delta=0.010`; a higher `k` would raise the noise floor and make small gains less likely to be admitted.
- **RRSI cost ridge.** The 10× ridge is already a relaxation of the paper default; the round-4 candidate shows what it still blocks. The result is cost-constrained by design.
- **No full candidate persistence.** RRSI history stores a truncated 100-char diff, so the exact round-4 instruction is lost. Future runs should persist the full candidate instruction/template.
- **No per-row RRSI scores.** The RRSI run stores round means, not per-row final scores, so a paired per-row test against v2 is not possible from these artifacts.

---

## 10. Reproduction

### App

```bash
cd ~/Documents/procept-foundry-demo
npm install
npm --prefix web install
npm run dev          # http://localhost:5173
npm run build        # static build -> web/dist
npm run preview      # serve the production build
```

Open the app, paste an OpenRouter key into the BYOK field, then use a Quick start preset (FrontierScience or ResearchRubrics) or upload a CSV. The preset creates the project, fills the form, and uploads the sample; press **Start** to run. After the RRSI tab removal, the app has only the Dataset Learning page.

### CLI

```bash
cd ~/Documents/procept-foundry-demo
OPENROUTER_API_KEY=... npm run smoke
DL_CSV_PATH=... OPENROUTER_API_KEY=... npm run frontier
DL_CSV_PATH=... OPENROUTER_API_KEY=... npm run research
DL_CSV_PATH=... OPENROUTER_API_KEY=... npm run research:sample
```

### This experiment

```bash
# no-LLM preflight
node experiments/head-to-head/run.js --check

# combined analysis (after the runs)
H2H_RRSI_RUN_NAME=h2h-rrsi-concurrent node experiments/head-to-head/analyze.js

# epoch-5 resume (only if a mid-epoch failure occurs)
DL_DB_PATH=/tmp/procept-h2h-v2.db DL_CONCURRENCY=2 LLM_MAX_TOKENS=8192 \
  node experiments/head-to-head/resume-v2.js
```

Artifacts:

- v2 DB: `/tmp/procept-h2h-v2.db`
- RRSI run: `/Users/silibama/Documents/dreambox/retrodict-browser/src/rrsi/runs/h2h-rrsi-concurrent/`
- Concise table: `experiments/head-to-head/RESULTS.md`
- This report: `experiments/head-to-head/REPORT.md`

---

## Appendix A — final v2 taxonomy (epoch 5, 10 rules)

**[4]** When a prompt asks to generate a hypothetical scenario or alternate timeline based on given conditions, construct a plausible progression of events. Detail necessary divergences from established reality, explain their logical consequences, and analyze the multi-dimensional impacts (e.g., geopolitical, technological, societal, economic) on subsequent worlds or present-day outcomes.

**[5]** When generating a detailed technical report or proposal for a system or architecture, specify core components and propose a technology stack. Justify technology selections based on the demands of the system (e.g., performance, scalability, reliability, cost, specific features). Include explanations of core logic, algorithms, code snippets for key components, relevant evaluation metrics, testing strategies, and a discussion of trade-offs and operational considerations. Provide specific examples and concrete details to illustrate technical choices and their implications.

**[6]** When a prompt requests specific examples, data points, or concrete details to illustrate a concept or fulfill a requirement, provide them. This includes, but is not limited to, naming specific entities, citing numerical statistics, providing real-world case studies, detailing step-by-step procedures, or referencing specific technical components. Ensure these examples are directly relevant to the prompt and sufficiently detailed to demonstrate understanding. Use data analysis techniques such as table-based comparisons, normalization of metrics, and trend analysis where multi-year data is available. Provide citations for all sources used.

**[7]** 2. When a prompt or rubric requires citations to support claims or provide evidence, include them. Cite academic papers, peer-reviewed studies, industry reports, official documentation, credible news sources, and primary historical documents as appropriate. Ensure citations are formatted correctly and directly support the assertions made. When referencing specific research, include author(s), year, and publication venue where possible. For quantitative data, cite the source and specify units and context.

**[8]** 3. When a prompt asks for a comparative analysis of distinct entities or concepts across multiple dimensions, synthesize these comparisons into a theoretical framework or model. This framework should elucidate underlying principles and be applicable for predicting outcomes in related scenarios or hypothetical situations. Structure comparisons using tables, matrices, or other visual aids where appropriate, and ensure a clear synthesis of findings rather than a mere list of points.

**[9]** When a prompt requests specific examples, data points, or concrete details to illustrate a concept or fulfill a requirement, provide them. This includes, but is not limited to, naming specific entities, citing numerical statistics, providing real-world case studies, detailing step-by-step procedures, or referencing specific technical components. Ensure these examples are directly relevant to the prompt and sufficiently detailed to demonstrate understanding. For comparative analyses, present data in tables and use normalization techniques where appropriate. Provide citations for all sources used.

**[10]** 2. When a prompt requests a comparative analysis of distinct entities or concepts across multiple dimensions, synthesize these comparisons into a theoretical framework or model. This framework should elucidate underlying principles and be applicable for predicting outcomes in related scenarios or hypothetical situations. Structure comparisons using tables, matrices, or other visual aids where appropriate, and ensure a clear synthesis of findings rather than a mere list of points.

**[11]** 3. When generating a detailed technical report or proposal for a system or architecture, specify core components and propose a technology stack. Justify technology selections based on system requirements (e.g., performance, scalability, reliability, cost, specific features). Include explanations of core logic, algorithms, code snippets for key components, relevant evaluation metrics, testing strategies, and a discussion of trade-offs and operational considerations. Provide specific examples and concrete details to illustrate technical choices and their implications.

**[12]** When a prompt requires illustrative examples or data points to support an argument or concept, provide specific, relevant, and verifiable details. Conversely, when the prompt emphasizes abstract concepts, underlying principles, or theoretical constructs, develop a coherent theoretical framework that synthesizes information and elucidates generalizable insights. If both are required, clearly delineate sections or integrate them thematically, ensuring that examples ground the theory and theory explains the examples.

**[13]** When analyzing the impact or influence of a subject across multiple societal, economic, technological, or personal domains, systematically evaluate both positive and negative effects within each domain. Synthesize these domain-specific findings into a comprehensive judgment, weighing the interplay of different impacts to arrive at a balanced conclusion. Evidence from academic studies, expert commentary, and relevant case studies should support the analysis in each domain.

## Appendix B — RRSI accepted harness

**Instruction**

```text
Provide a comprehensive and structured analysis of the specified topic. Begin by defining key terms and concepts. Then, detail applications, recent advancements, significant challenges, and current adoption trends. Ensure all sections are clearly delineated and logically connected. Adhere strictly to the required output format specified in the template.
```

**Template**

```json
{"answer":"...","explanation":"..."}
```
