# Perovskite RSI hill climb: 23 epochs with the code rubric

The dataset-learning-v2 loop learned a taxonomy of prompt rules for generating
2D hybrid perovskite crystal structures. Over 23 epochs, 8 candidate rule sets
were accepted and 15 were rejected. Holdout validity went from 1 of 12
structures to 7 of 12. The mean checker reward on the holdout went from 0.24 to
0.68. Part of that gain came from a token-limit change and not from the rules
(see [What the numbers do and don't show](#what-the-numbers-do-and-dont-show)).

| | Epoch 1 (first rules) | Epoch 22 (final accepted) |
|---|---|---|
| Holdout mean reward (12 rows) | 0.236 | 0.683 |
| Holdout valid structures | 1 / 12 | 7 / 12 |
| Holdout file-gate failures (score 0) | 7 / 12 | 1 / 12 |
| Rules in the taxonomy | 3 | 7 |
| Taxonomy length | 542 words | 2,151 words |

## Setup

| Item | Value |
|---|---|
| Task | Given a spacer cation (SMILES and formula), a B-site metal and an X-site halide, write one VASP 5 POSCAR for an n = 1 <100> 2D hybrid perovskite |
| Data | 60 rows spread across `data/perovskite-sft.csv`: 48 in the pool, 12 in a fixed holdout |
| Model | `claude-sonnet-5-5` for every agent (student, diagnostician, rewriter, meta), reasoning effort low |
| Grader | `sft_data/checker.py` as a code rubric (`rubric_mode = 'code'`): a file gate plus chemistry 30, framework 25, inorganic 15, molecular 10, sterics 10, packing 10. An invalid structure has its reward halved |
| Per epoch | 24 train rows sampled from the pool and answered with the current accepted rules. The rewriter sees the wrong rows and the checker's deductions (dock), and proposes up to 3 edits |
| Gate set | 12 of those train rows plus the 12 holdout rows, answered with the candidate rules |
| Gate | Accept if repairs ≥ 2 and the gate-set score drops by no more than 0.05 against the last accepted round |
| Runner | `npm run perovskite` (epochs 1–3), then `npm run perovskite -- --resume` (epochs 4–23) |
| Token limits | Epochs 1–3: `LLM_MAX_TOKENS=16000`, 400 s timeout. Epochs 4–23: `LLM_MAX_TOKENS=48000`, 900 s timeout, and the undici 5-minute socket timeout disabled |
| Restarts | None. The runner calls `runEpoch` directly, so the 3-strikes restart in `runAll` never applied |

## Epoch by epoch

- **Train** is the 24 train rows scored with the accepted rules going into the epoch. Each epoch samples different rows.
- **Gate new / Gate prev** are the gate-set score with the candidate rules, and with the last accepted rules.
- **Holdout** is the 12 holdout rows only, scored with the candidate rules.
- **Valid** counts structures that passed the file gate and were not halved for being invalid.

| Epoch | Result | Rules | Train | Gate new | Gate prev | Holdout | Holdout valid | Repairs | Regressions | Gate reason |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Accepted | 0 → 3 | 0.244 | 0.176 | n/a | 0.236 | 1 | 7 | 4 | First rule set |
| 2 | Accepted | 3 → 4 | 0.214 | 0.285 | 0.275 | 0.273 | 0 | 13 | 4 | Score +0.010 |
| 3 | Accepted | 4 → 4 | 0.207 | 0.364 | 0.230 | 0.376 | 1 | 13 | 2 | Score +0.134 |
| 4 | Accepted | 4 → 5 | 0.410 | 0.542 | 0.394 | 0.614 | 5 | 10 | 7 | Score +0.148 |
| 5 | Rejected | 5 (tried 8) | 0.618 | 0.504 | 0.653 | 0.596 | 5 | 7 | 10 | Drop 0.149 |
| 6 | Accepted | 5 → 6 | 0.405 | 0.489 | 0.513 | 0.570 | 4 | 9 | 9 | Drop 0.025, within limit |
| 7 | Rejected | 6 (tried 7) | 0.538 | 0.423 | 0.539 | 0.518 | 4 | 6 | 10 | Drop 0.115 |
| 8 | Rejected | 6 (tried 6) | 0.538 | 0.484 | 0.561 | 0.496 | 6 | 8 | 12 | Drop 0.076 |
| 9 | Rejected | 6 (tried 8) | 0.558 | 0.511 | 0.577 | 0.507 | 4 | 6 | 10 | Drop 0.066 |
| 10 | Rejected | 6 (tried 6) | 0.498 | 0.435 | 0.492 | 0.638 | 6 | 7 | 8 | Drop 0.058 |
| 11 | Rejected | 6 (tried 8) | 0.498 | 0.462 | 0.534 | 0.524 | 5 | 5 | 11 | Drop 0.073 |
| 12 | Rejected | 6 (tried 7) | 0.500 | 0.407 | 0.537 | 0.457 | 4 | 5 | 11 | Drop 0.130 |
| 13 | Rejected | 6 (tried 6) | 0.492 | 0.400 | 0.511 | 0.439 | 4 | 6 | 11 | Drop 0.111 |
| 14 | Accepted | 6 → 7 | 0.517 | 0.599 | 0.554 | 0.699 | 8 | 9 | 8 | Score +0.045 |
| 15 | Rejected | 7 (tried 6) | 0.312 | 0.453 | 0.528 | 0.633 | 8 | 11 | 5 | Drop 0.075 |
| 16 | Rejected | 7 (tried 5) | 0.489 | 0.452 | 0.641 | 0.547 | 5 | 6 | 10 | Drop 0.188 |
| 17 | Rejected | 7 (tried 6) | 0.471 | 0.509 | 0.610 | 0.615 | 6 | 6 | 8 | Drop 0.102 |
| 18 | Rejected | 7 (tried 5) | 0.480 | 0.542 | 0.671 | 0.522 | 6 | 7 | 7 | Drop 0.130 |
| 19 | Accepted | 7 → 6 | 0.428 | 0.575 | 0.588 | 0.713 | 7 | 7 | 7 | Drop 0.013, within limit |
| 20 | Rejected | 6 (tried 6) | 0.469 | 0.490 | 0.607 | 0.508 | 4 | 7 | 8 | Drop 0.118 |
| 21 | Rejected | 6 (tried 9) | 0.480 | 0.483 | 0.576 | 0.549 | 5 | 6 | 8 | Drop 0.093 |
| 22 | Accepted | 6 → 7 | 0.494 | 0.581 | 0.535 | 0.683 | 7 | 11 | 4 | Score +0.046 |
| 23 | Rejected | 7 (tried 6) | 0.404 | 0.427 | 0.565 | 0.592 | 7 | 7 | 9 | Drop 0.138 |

**Accepted versions only** (the climb itself):

| Accepted at epoch | Rules | Words | Gate new | Holdout | Holdout valid |
|---|---|---|---|---|---|
| 1 | 3 | 542 | 0.176 | 0.236 | 1 / 12 |
| 2 | 4 | 713 | 0.285 | 0.273 | 0 / 12 |
| 3 | 4 | 938 | 0.364 | 0.376 | 1 / 12 |
| 4 | 5 | 1,405 | 0.542 | 0.614 | 5 / 12 |
| 6 | 6 | 1,642 | 0.489 | 0.570 | 4 / 12 |
| 14 | 7 | 1,902 | 0.599 | 0.699 | 8 / 12 |
| 19 | 6 | 1,834 | 0.575 | 0.713 | 7 / 12 |
| 22 | 7 | 2,151 | 0.581 | 0.683 | 7 / 12 |

## Where the points were lost

Each structure falls into one of three outcomes: it fails the file gate and
scores 0, it passes but is invalid and has its reward halved, or it is valid.

| Epoch | Train: score 0 | Train: halved | Train: valid | Holdout: score 0 | Holdout: halved | Holdout: valid |
|---|---|---|---|---|---|---|
| 1 | 13 | 9 | 2 | 7 | 4 | 1 |
| 2 | 15 | 7 | 2 | 4 | 8 | 0 |
| 3 | 15 | 7 | 2 | 2 | 9 | 1 |
| 4 | 0 | 21 | 3 | 0 | 7 | 5 |
| 5 | 5 | 6 | 13 | 0 | 7 | 5 |
| 6 | 8 | 10 | 6 | 1 | 7 | 4 |
| 7 | 2 | 15 | 7 | 2 | 6 | 4 |
| 8 | 2 | 15 | 7 | 5 | 1 | 6 |
| 9 | 1 | 17 | 6 | 3 | 5 | 4 |
| 10 | 2 | 18 | 4 | 1 | 5 | 6 |
| 11 | 2 | 18 | 4 | 3 | 4 | 5 |
| 12 | 2 | 17 | 5 | 4 | 4 | 4 |
| 13 | 3 | 16 | 5 | 4 | 4 | 4 |
| 14 | 4 | 13 | 7 | 2 | 2 | 8 |
| 15 | 14 | 3 | 7 | 4 | 0 | 8 |
| 16 | 9 | 4 | 11 | 2 | 5 | 5 |
| 17 | 7 | 9 | 8 | 2 | 4 | 6 |
| 18 | 7 | 8 | 9 | 5 | 1 | 6 |
| 19 | 8 | 8 | 8 | 0 | 5 | 7 |
| 20 | 4 | 14 | 6 | 3 | 5 | 4 |
| 21 | 7 | 8 | 9 | 2 | 5 | 5 |
| 22 | 6 | 9 | 9 | 1 | 4 | 7 |
| 23 | 7 | 11 | 6 | 4 | 1 | 7 |

The next table shows the mean points lost per holdout row in each checker
group, out of each group's maximum. It counts only structures that passed the
file gate: a gate failure loses everything and has no group breakdown.

| Epoch | Chemistry /30 | Framework /25 | Inorganic /15 | Molecular /10 | Sterics /10 | Packing /10 |
|---|---|---|---|---|---|---|
| 1 | 0.0 | 0.0 | 0.4 | 0.0 | 0.0 | 2.3 |
| 2 | 4.0 | 0.0 | 0.7 | 1.7 | 2.1 | 3.6 |
| 3 | 4.5 | 0.0 | 2.3 | 2.3 | 4.5 | 2.4 |
| 4 | 4.0 | 1.4 | 2.8 | 2.0 | 4.7 | 1.2 |
| 6 | 0.0 | 0.0 | 1.8 | 0.2 | 0.0 | 6.2 |
| 14 | 0.5 | 0.0 | 2.2 | 0.4 | 2.8 | 0.3 |
| 19 | 2.8 | 0.0 | 2.6 | 1.3 | 5.5 | 0.4 |
| 22 | 2.8 | 0.0 | 2.3 | 1.1 | 3.3 | 0.5 |

(Only the accepted epochs are shown. The per-epoch numbers for every epoch can
be recomputed from `row_history` in `perovskite-rsi.db`.)

What this shows:

- **The file gate was the first wall.** In epochs 1–3, 13–15 of the 24 train
  answers scored 0, mostly empty or truncated replies. From epoch 4 this
  dropped to 0–2. That coincides with rule 1 ("write the file first") and with
  the token cap going from 16k to 48k.
- **The invalid-structure halving was the second wall.** Once files parsed,
  most answers were halved for a severe violation: clashes, cations merged by
  short contacts, or cells too empty. Packing losses on valid structures fell
  from 6.2 points (epoch 6) to 0.3–0.5 once the density and interdigitation
  rules (2, 7, then 8) landed.
- **Sterics and inorganic are the remaining losses.** Sterics still costs
  3–5 of its 10 points on the holdout, and B–X bond lengths and octahedral
  distortion cost about 2 of 15. The framework group is almost never docked.

## How the taxonomy grew

| Accepted at | Added | Edited | Removed |
|---|---|---|---|
| 1 | 1 Output completeness first, 2 Compact dense cell, 3 Cation identity and charge | | |
| 2 | 4 Cation-type checks (dications span the gap) | 1, 2 | |
| 3 | | 1, 2, 4 | |
| 4 | 5 Contact separation (anything under 1.9 Å reads as a bond) | 2, 3 | |
| 6 | 6 Clash-free build recipe | 1, 2 | |
| 14 | 7 Interdigitation rule for monocations | 1, 2 | |
| 19 | 8 Clash-free packing recipe for a monocation layer (merges 6 and 7) | 1, 4 | 6, 7 |
| 22 | 9 Hydrogen placement by fixed offsets | 1 | |

The final 7 rules, summarized:

| # | Rule | What it tells the model |
|---|---|---|
| 1 | Write the file first | Think for at most five short lines, then emit the POSCAR with no verification pass. Build the cation as a rod from N, with fixed geometry for the chain, rings and halides |
| 2 | Density and cell height | The formula for c is a ceiling: never go more than about 5% above it. Fix clashes by interdigitating, tilting more or staggering, never by growing the cell. Formulas are given per cation type |
| 3 | Cation identity and charge | Use exactly the given cation, with the same atoms, H count and stereocentres. A monocation gives A₂BX₄ with two copies, a dication gives ABX₄ with one. Chiral cations must not use inversion or a mirror for the second copy |
| 4 | Cation-type checks | A dication is Dion–Jacobson with c = 6.2 Å + N…N·cos(tilt) and no margin. For NH₂⁺ or NH⁺ ends, put the bulky groups sideways. For NH₃⁺, aim each N–H at a different halide |
| 5 | Contact separation | Keep any two atoms at least 1.9 Å apart, or the checker reads them as bonded. Put the two cations in different columns, around (0.25, 0.25) and (0.75, 0.75), and keep each one narrow enough that its periodic image stays clear |
| 8 | Packing recipe for a monocation layer | Put the cations in parallel columns. Interdigitate long ones and leave a gap for short ones. Keep the lateral width under a/2 and the H atoms off the backbone plane |
| 9 | Hydrogen placement by fixed offsets | Build H last, using fixed offsets for CH₂, CH₃, NH₃⁺, NH₂⁺, aromatic and chair-ring positions. Keep every non-geminal H pair at least 1.8 Å apart |

The full text is in [`final-rules.md`](final-rules.md) and
[`final-rules.json`](final-rules.json).

### What the rejected epochs tried

| Epochs | What the candidate tried | Why it failed the gate |
|---|---|---|
| 5 | Three new rules at once, including an output budget and fallback for large cations and tail-clash avoidance for compact cations | Gate set dropped 0.149; 10 regressions against 7 repairs |
| 7–13 | Four attempts at a new geometry rule on top of rule 6: interdigitated packing (7), tight-cell layout (9), NH₃/NH₂ construction (11), interdigitation recipe (12). Epochs 8, 10 and 13 only reworded existing rules | Each dropped the gate set by 0.058–0.130. Epoch 14 accepted a shorter interdigitation rule |
| 15–18 | Merging rules 6 and 7 into one packing recipe (rule 8), sometimes also deleting rule 5 | Dropped 0.075–0.188. Epoch 19 accepted the merge with rule 5 kept |
| 20–21 | Rewording existing rules (20), then three new rules (21), including a fallback for large, fused-ring or chiral cations and a rule for small saturated rings | Dropped 0.093–0.118 |
| 23 | Folding rules 5 and 8 into one contact-and-packing rule | Dropped 0.138 |

## What the numbers do and don't show

- **The holdout is small and not truly unseen.** The holdout has 12 rows and
  is reused every epoch. The gate reads it to accept or reject, so the accepted
  versions are selected partly on it. One structure moves the holdout mean by
  about 0.08. Treat the 0.24 → 0.68 change as a direction, not a precise
  effect size.
- **Part of the epoch 4 jump is infrastructure.** Epochs 1–3 ran with a 16k
  token cap and the default socket timeout, so many replies were empty or cut
  off and scored 0. Epoch 4 onward ran with 48k tokens and no socket timeout.
  Rule 1 and the higher cap both reduced zero-score answers, and this run
  cannot separate their effects.
- **The train column measures the rules going in, on different rows each
  epoch.** It is noisy (0.31–0.62 after epoch 3) and is not a learning curve
  on its own.
- **The gate was strict here.** 15 of 23 candidates were rejected, including
  8 in a row (epochs 7–13). Every rejection came from the "score must not drop
  by more than 0.05" condition, never from too few repairs. With noise this
  large on 24 rows, some good candidates were probably rejected.
- **Baseline context, not a comparison.** On a teammate's branch
  (`origin/Austin-Chan-Baseline`), one-shot Claude Sonnet 5.5 scored a mean
  reward of 0.492 and 3/36 valid on the 36 validation inputs. That is a
  different input set and a different prompt and token setup, so it is not
  directly comparable. Our epoch 1 no-rules train score was much lower
  (0.244), mostly because of truncated replies under the 16k cap.

## Next steps

1. Rerun epoch 0 (no rules) with the 48k cap on the same 12 holdout rows, to
   separate the effect of the rules from the token-cap change.
2. Score the epoch 22 rules on unseen rows: the rest of `perovskite-sft.csv`
   or `data/perovskite-test.csv`, ideally the same 36 validation inputs as the
   baseline.
3. Try rule programs (`dreambox2-tools` / `src/dataset-learning-v2/programs.js`):
   sterics and H placement, the remaining losses, are exactly the geometry the
   rewriter can now hand to tested Python tools instead of prose.

## Files

| File | Contents |
|---|---|
| `perovskite-rsi.db` | Full run: every answer (POSCAR), score, dock, candidate and accepted taxonomy, epoch metrics, log |
| `perovskite-rsi-summary.json` | Runner summary for epochs 4–23 and the final rules |
| `run-epochs-1-3.log`, `run-epochs-4-23.log` | Console logs of the two runs |
| `final-rules.md`, `final-rules.json` | Final accepted taxonomy (epoch 22), full text |
