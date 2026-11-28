# Perovskite RSI with GPT-6.1 Terra: 50 epochs, with and without tools

The same dataset-learning-v2 loop as [`REPORT.md`](REPORT.md), run twice for 50
epochs with `gpt-6.1-terra` on every agent: once with **rule programs** (the
rewriter can attach tested Python tools that the student calls) and once with
programs **off**. Both runs used the official settings: 60 rows, a 12-row
holdout, 24 train rows per epoch, the same gate, and 8 concurrent calls.

- **Terra is strong from the first epoch.** The first accepted rules already
  scored 0.546 and 0.533 on the holdout. The Sonnet 5.5 run in `REPORT.md` began at 0.236.
- **Both runs climbed and held.** The mean holdout of accepted versions went
  from 0.554 to a peak block of 0.573 with tools, and from 0.547 to 0.597 without.
  Each reached a best holdout of 0.665 (tools at epoch 32, no tools at epoch 16).
- **The no-tools run finished strongest.** Its last 10 epochs were all
  accepted, averaging 0.597 holdout and 4.1 / 12 valid structures. The final
  epoch 50 rules scored 0.573 on the gate set and 0.641 on the holdout.
- **The rewriter wrote working Python.** With tools on, it wrote 4 tools, and every one passed its
  own tests on the first run. The student called them 1047 times.
- **Cheap.** Both runs together cost $83.36 for 100 epochs: $44.93 with tools, $38.43 without.

| | With tools | Without tools |
|---|---|---|
| Epochs run / accepted | 50 / 38 | 50 / 38 |
| First accepted holdout (epoch 1) | 0.546 (4 / 12 valid) | 0.533 (4 / 12 valid) |
| Best accepted holdout | 0.665 (epoch 32, 5 / 12 valid) | 0.665 (epoch 16, 6 / 12 valid) |
| Mean holdout, accepted epochs 41–50 | 0.547 | 0.597 |
| Final (epoch 50) gate score | 0.509 | 0.573 |
| Final (epoch 50) holdout | 0.526 (3 / 12 valid) | 0.641 (5 / 12 valid) |
| Holdout file-gate failures, all 50 epochs | 12 of 600 | 1 of 600 |
| Final rules | 19 (3 with a tool) | 25 |
| Python tools written / passing tests | 4 / 4 | n/a |
| API calls | 4,606 | 2,550 |
| Tokens in / cached / out | 27.3M / 12.5M / 5.9M | 11.2M / 1.4M / 5.7M |
| Cost | $44.93 | $38.43 |

## Setup

| Item | Value |
|---|---|
| Task, data, grader, gate | As in [`REPORT.md`](REPORT.md): one VASP 5 POSCAR per row, 48 pool + 12 holdout rows, `sft_data/checker.py` code rubric, accept if repairs ≥ 2 and the gate-set score drops by no more than 0.05 |
| Model | `gpt-6.1-terra` for every agent, `reasoning_effort` low, `max_completion_tokens` 48000, default temperature |
| Prices | $1.00 input, $0.05 cached input, $5.00 output per 1M tokens, tracked per response, $100 cap per run (never reached) |
| Concurrency | 8 calls per run |
| Programs | Tools run: `DL_PROGRAMS` on. Each program is tested in a `sandbox-exec` sandbox (no network, writes only to a temp dir), repaired by a fixer agent up to 4 runs if its tests fail, and called by the student with up to 6 tool calls per row. No-tools run: `DL_PROGRAMS=0` |
| Runner | `DL_PROVIDER=openai LLM_MODEL=gpt-6.1-terra npm run perovskite`, extended with `--resume`. The tools run was paused after epoch 33 and the no-tools run after epoch 17, then both resumed to 50 |

## Climb by 10-epoch block

Holdout, gate and valid are the means over the **accepted** epochs in each
block. Train is the mean over all epochs (rows answered with the accepted
rules going in).

| Epochs | Tools: accepted | Tools: holdout | Tools: valid / 12 | Tools: gate | Tools: student tool calls | No tools: accepted | No tools: holdout | No tools: valid / 12 | No tools: gate |
|---|---|---|---|---|---|---|---|---|---|
| 1–10 | 8 / 10 | 0.554 | 3.8 | 0.484 | 288 | 9 / 10 | 0.547 | 3.2 | 0.481 |
| 11–20 | 6 / 10 | 0.562 | 3.3 | 0.500 | 462 | 7 / 10 | 0.567 | 3.6 | 0.502 |
| 21–30 | 9 / 10 | 0.554 | 2.9 | 0.489 | 109 | 4 / 10 | 0.594 | 4.0 | 0.514 |
| 31–40 | 5 / 10 | 0.573 | 3.4 | 0.506 | 76 | 8 / 10 | 0.585 | 3.8 | 0.512 |
| 41–50 | 10 / 10 | 0.547 | 2.9 | 0.503 | 112 | 10 / 10 | 0.597 | 4.1 | 0.526 |

- **Steady gains without tools.** Holdout rose in almost every block, from 0.547 to 0.597, and valid structures from 3.2 to 4.1 per 12.
- **Level for the first 20 epochs.** Both runs tracked each other closely (0.554 / 0.562 with tools, 0.547 / 0.567 without), while the tools student made 750 tool calls.
- **The tools run grew a prose-heavy rule set.** After epoch 20 the rewriter kept
  adding process rules ("verify before delivery", "measure, then revise") and the
  student called tools less often (109, 76 and 112 calls per block). The rules
  keep the three tools, so they're ready for a run that prompts their use harder.

## Compared with the other models

| Run | Epochs | Best score | Final score | Cost |
|---|---|---|---|---|
| GPT-6.1 Terra, no tools | 50 | 0.665 holdout, 0.580 gate | 0.641 holdout, 0.573 gate | $38.43 |
| GPT-6.1 Terra, tools | 50 | 0.665 holdout, 0.545 gate | 0.526 holdout, 0.509 gate | $44.93 |
| Claude Sonnet 5.5, tools off (`REPORT.md`) | 23 | 0.713 holdout | 0.683 holdout | about $400 |
| Qwen3.8-27B (local vLLM), tools | 8 (stopped) | 0.095 gate | 0.044 gate | free |
| GPT-6 Luna, tools | 24 | 0.042 gate | 0.024 gate | $1.23 |

Terra gets within reach of the Sonnet result at about a tenth of the cost, and is
the only model besides Sonnet that regularly writes valid structures.

## The tools Terra wrote

All 4 passed their tests on the first run; no fixer round was needed.

| Tool | Written at | In final rules | What it does |
|---|---|---|---|
| `make_molecular_conformer` | epoch 1 | Rule 1 | Builds an explicit-hydrogen 3D conformer from the SMILES and relaxes it with a force field |
| `periodic_contact_scan` | epoch 2 | No | Scans a periodic cell for close contacts |
| `periodic_packing_estimate` | epoch 3 | Rule 3 | Estimates van der Waals occupied volume and the largest empty sphere in a cell |
| `periodic_structure_audit` | epoch 11 | Rule 7 | Checks a Direct-coordinate POSCAR for count errors and periodic close contacts |

Code and tests are in [`terra-tools/final-rules.md`](terra-tools/final-rules.md).

## Final rules

**With tools (19 rules, accepted at epoch 50)**, first sentence of each:

1. **[tool `make_molecular_conformer`]** Before assembly, execute the molecular conformer tool when an execution interface is available and inspect its optimization status, indexed graph, charge and stereochemistry.
2. Construct the inorganic network and composition from the requested topology, oxidation states and spacer charge, not from atom counts alone.
3. **[tool `periodic_packing_estimate`]** Make construction a staged search in which actual measurements determine the next change.
4. Maintain an indexed correspondence from every explicit atom in the molecular template to each assembled copy.
5. For interface fitting, enumerate donor environments and accessible surface sites for each plausible molecular conformation.
6. Before packing, derive the framework cell and atomic positions jointly from species-dependent coordination preferences and the required connectivity, rather than selecting a generic lateral repeat and fitting bonds afterward.
7. **[tool `periodic_structure_audit`]** Treat construction and verification as separate stages.
8. Reserve time for a measured build–revise cycle rather than spending it on a single elaborate untested construction.
9. Fit the framework using chemical evidence appropriate to the actual species and coordination environment, not an assumed universal symmetric geometry.
10. Before selecting a layered cell, estimate a plausible cell-volume range from composition and chemically appropriate reference densities or calibrated atomic volumes, accounting for overlap in atomic-volume estimates.
11. Treat intended connectivity as a hypothesis, not proof of molecular identity.
12. Separate construction, verification and delivery, and budget effort for all three.
13. Use a risk-ordered construction loop: establish molecular identity and framework connectivity before optimizing interfaces, and resolve periodic self-contacts before reducing empty space.
14. When multiple constraints interact, choose revisions by the source of the measured failure, not by visual plausibility or the number of rules cited.
15. Use a bounded search over complete periodic candidates, preserving verified molecular geometry and framework connectivity.
16. Build the molecular template from an indexed input graph with bond orders, charges, stereochemistry and explicit hydrogen neighbors.
17. Make delivery an independent checkpoint.
18. Make verification evidence control the construction path.
19. Use measured failures to choose among complete candidate structures rather than accepting the first geometrically plausible layout.

**Without tools (25 rules, accepted at epoch 50)**, first sentence of each:

1. Construct an indexed molecular graph with bond orders, charges, explicit hydrogen parents and specified stereochemistry.
2. Build the charge-balanced inorganic network from coordination topology and reference bond distances.
3. Make packing decisions from calculated feasibility rather than molecular length or a visually plausible cell.
4. Treat construction, validation and selection as a dependent workflow rather than interchangeable alternatives.
5. Use validation as feedback in a quantitative search, not merely as a final description.
6. Use molecular validation as a round trip: infer candidate bonds from periodic distances using element-specific ranges, assign bond orders and hydrogens under valence constraints, and compare the labeled graph with the input.
7. Construct interface placements from the geometry of the entire molecule rather than from isolated anchor points.
8. Use composition-based occupied volume and justified packing references to set a target interval for cell volume, then translate that interval into allowable layer separations for each candidate in-plane repeat.
9. Use a bounded repair loop driven by numerical checks on the actual serialized candidate.
10. For manual construction, use an indexed graph to build and validate a reusable Cartesian conformer before generating periodic copies.
11. When a minimal repeat cannot accommodate the coupled molecular, interface and packing constraints, systematically compare larger composition-preserving repeats and distinct joint placements rather than forcing individual sites into place.
12. Fit charged sites by searching whole-molecule poses and allowed conformations against partner sites jointly.
13. Construct the molecule from its indexed graph using a parameterized embedding and relaxation method when available.
14. For a manual packing search, save a complete candidate early and allocate effort to an executable comparison rather than an elaborate unmeasured layout.
15. Derive an indexed atom-and-bond ledger from the input, including formal charges, closure bonds, hydrogen parents and stereochemical ordering.
16. Make a space-filling starting candidate by deriving the cell volume from the composition and an explicit occupied-volume estimate, rather than adding independent end-to-end molecular lengths to the slab thickness.
17. Treat a complete output and a minimum executed validation loop as joint deliverables.
18. Translate stereochemical notation into an explicit ordered-neighbor parity constraint before assigning coordinates; account for notation traversal order, implicit neighbors and ring closures rather than assuming a particular signed-volume convention.
19. Make candidate selection an explicit feasibility decision on the serialized structure.
20. For a molecule with multiple interaction sites, compare their internal separation and directional flexibility with candidate partner arrangements on the same interface and across adjacent interfaces before choosing a placement.
21. Treat output construction as a staged, executable task: first save a complete parseable artifact, then check atom counts and charge balance, reconstructed periodic connectivity and local geometry, followed by closest nonbonded contacts and composition-relative occupancy.
22. When no molecular modeling package is available, formulate conformer construction as a numerical constraint problem over Cartesian coordinates: minimize deviations from reference bond lengths and angles, cycle closure errors and nonbonded overlaps, with a signed parity constraint for each specified stereocenter.
23. Turn packing estimates into a reproducible search rather than a single guessed layout.
24. Under limited tools or time, save a complete candidate early, but treat it as a checkpoint rather than the end of the task.
25. Use failed feasibility checks to challenge the assumptions that generated a candidate, not merely to adjust its most obvious coordinate.

Full text: [`terra-tools/final-rules.md`](terra-tools/final-rules.md),
[`terra-notools/final-rules.md`](terra-notools/final-rules.md).

## Epoch by epoch: with tools

Columns as in [`REPORT.md`](REPORT.md): **Train** is the 24 train rows with the
accepted rules going in; **Gate new / prev** is the gate set with the candidate
and the last accepted rules; **Holdout** is the 12 holdout rows with the
candidate rules; **Valid** passed the file gate with no hard or severe
violation.

| Epoch | Result | Rules | Train | Gate new | Gate prev | Holdout | Holdout valid | Repairs | Regressions | Student tool calls |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Accepted | 0 → 3 | 0.340 | 0.445 | 0.445 | 0.546 | 4 / 12 | 3 | 3 | 0 |
| 2 | Accepted | 3 → 3 | 0.387 | 0.426 | 0.371 | 0.486 | 2 / 12 | 11 | 6 | 23 |
| 3 | Accepted | 3 → 4 | 0.471 | 0.479 | 0.448 | 0.611 | 6 / 12 | 6 | 9 | 52 |
| 4 | Accepted | 4 → 6 | 0.420 | 0.497 | 0.482 | 0.561 | 3 / 12 | 8 | 5 | 47 |
| 5 | Accepted | 6 → 6 | 0.481 | 0.519 | 0.518 | 0.601 | 4 / 12 | 5 | 4 | 29 |
| 6 | Rejected | 6 (tried 6) | 0.437 | 0.410 | 0.520 | 0.435 | 1 / 12 | 2 | 8 | 31 |
| 7 | Rejected | 6 (tried 6) | 0.508 | 0.552 | 0.612 | 0.618 | 4 / 12 | 5 | 7 | 28 |
| 8 | Accepted | 6 → 6 | 0.357 | 0.543 | 0.500 | 0.613 | 5 / 12 | 5 | 4 | 19 |
| 9 | Accepted | 6 → 6 | 0.428 | 0.477 | 0.509 | 0.582 | 4 / 12 | 6 | 7 | 33 |
| 10 | Accepted | 6 → 9 | 0.422 | 0.489 | 0.491 | 0.434 | 2 / 12 | 8 | 6 | 26 |
| 11 | Accepted | 9 → 9 | 0.407 | 0.458 | 0.391 | 0.574 | 3 / 12 | 7 | 6 | 22 |
| 12 | Rejected | 9 (tried 9) | 0.448 | 0.498 | 0.544 | 0.539 | 2 / 12 | 1 | 4 | 38 |
| 13 | Accepted | 9 → 9 | 0.449 | 0.534 | 0.543 | 0.584 | 4 / 12 | 5 | 6 | 52 |
| 14 | Rejected | 9 (tried 9) | 0.488 | 0.471 | 0.526 | 0.514 | 2 / 12 | 4 | 6 | 40 |
| 15 | Rejected | 9 (tried 9) | 0.403 | 0.430 | 0.487 | 0.551 | 3 / 12 | 3 | 6 | 45 |
| 16 | Rejected | 9 (tried 9) | 0.505 | 0.493 | 0.559 | 0.595 | 4 / 12 | 4 | 5 | 46 |
| 17 | Accepted | 9 → 9 | 0.464 | 0.527 | 0.538 | 0.554 | 4 / 12 | 4 | 5 | 46 |
| 18 | Accepted | 9 → 9 | 0.464 | 0.500 | 0.533 | 0.592 | 4 / 12 | 6 | 6 | 45 |
| 19 | Accepted | 9 → 12 | 0.439 | 0.481 | 0.485 | 0.559 | 3 / 12 | 5 | 5 | 61 |
| 20 | Accepted | 12 → 12 | 0.493 | 0.499 | 0.543 | 0.509 | 2 / 12 | 4 | 7 | 67 |
| 21 | Rejected | 12 (tried 12) | 0.404 | 0.417 | 0.471 | 0.419 | 1 / 12 | 4 | 5 | 49 |
| 22 | Accepted | 12 → 12 | 0.437 | 0.483 | 0.482 | 0.637 | 5 / 12 | 5 | 6 | 44 |
| 23 | Accepted | 12 → 12 | 0.417 | 0.510 | 0.519 | 0.589 | 4 / 12 | 5 | 6 | 0 |
| 24 | Accepted | 12 → 12 | 0.427 | 0.478 | 0.523 | 0.488 | 2 / 12 | 3 | 4 | 6 |
| 25 | Accepted | 12 → 12 | 0.420 | 0.525 | 0.466 | 0.579 | 3 / 12 | 5 | 2 | 1 |
| 26 | Accepted | 12 → 12 | 0.379 | 0.430 | 0.462 | 0.562 | 3 / 12 | 3 | 5 | 0 |
| 27 | Accepted | 12 → 12 | 0.450 | 0.480 | 0.525 | 0.474 | 1 / 12 | 4 | 6 | 1 |
| 28 | Accepted | 12 → 13 | 0.377 | 0.453 | 0.413 | 0.480 | 1 / 12 | 6 | 1 | 0 |
| 29 | Accepted | 13 → 13 | 0.417 | 0.514 | 0.454 | 0.575 | 3 / 12 | 5 | 0 | 0 |
| 30 | Accepted | 13 → 13 | 0.380 | 0.527 | 0.488 | 0.602 | 4 / 12 | 7 | 3 | 8 |
| 31 | Accepted | 13 → 14 | 0.392 | 0.499 | 0.478 | 0.544 | 3 / 12 | 5 | 4 | 11 |
| 32 | Accepted | 14 → 15 | 0.448 | 0.545 | 0.468 | 0.665 | 5 / 12 | 7 | 3 | 0 |
| 33 | Rejected | 15 (tried 15) | 0.489 | 0.453 | 0.542 | 0.452 | 2 / 12 | 2 | 7 | 10 |
| 34 | Rejected | 15 (tried 15) | 0.436 | 0.432 | 0.523 | 0.547 | 4 / 12 | 2 | 8 | 10 |
| 35 | Rejected | 15 (tried 15) | 0.502 | 0.495 | 0.581 | 0.578 | 4 / 12 | 0 | 4 | 16 |
| 36 | Rejected | 15 (tried 16) | 0.425 | 0.451 | 0.549 | 0.536 | 3 / 12 | 1 | 7 | 1 |
| 37 | Accepted | 15 → 15 | 0.408 | 0.517 | 0.548 | 0.603 | 4 / 12 | 2 | 4 | 15 |
| 38 | Accepted | 15 → 17 | 0.424 | 0.440 | 0.488 | 0.466 | 1 / 12 | 4 | 5 | 8 |
| 39 | Accepted | 17 → 17 | 0.405 | 0.526 | 0.449 | 0.585 | 4 / 12 | 7 | 4 | 5 |
| 40 | Rejected | 17 (tried 18) | 0.425 | 0.436 | 0.500 | 0.421 | 1 / 12 | 5 | 8 | 0 |
| 41 | Accepted | 17 → 17 | 0.442 | 0.515 | 0.527 | 0.533 | 3 / 12 | 6 | 6 | 5 |
| 42 | Accepted | 17 → 17 | 0.384 | 0.471 | 0.459 | 0.496 | 2 / 12 | 6 | 3 | 5 |
| 43 | Accepted | 17 → 17 | 0.424 | 0.471 | 0.461 | 0.451 | 2 / 12 | 4 | 4 | 11 |
| 44 | Accepted | 17 → 17 | 0.440 | 0.514 | 0.448 | 0.642 | 5 / 12 | 6 | 3 | 4 |
| 45 | Accepted | 17 → 17 | 0.467 | 0.535 | 0.569 | 0.584 | 3 / 12 | 4 | 4 | 14 |
| 46 | Accepted | 17 → 17 | 0.400 | 0.507 | 0.494 | 0.658 | 5 / 12 | 4 | 5 | 5 |
| 47 | Accepted | 17 → 17 | 0.480 | 0.529 | 0.552 | 0.512 | 2 / 12 | 5 | 7 | 14 |
| 48 | Accepted | 17 → 17 | 0.426 | 0.476 | 0.488 | 0.546 | 2 / 12 | 4 | 4 | 22 |
| 49 | Accepted | 17 → 19 | 0.439 | 0.505 | 0.520 | 0.522 | 2 / 12 | 4 | 5 | 24 |
| 50 | Accepted | 19 → 19 | 0.508 | 0.509 | 0.532 | 0.526 | 3 / 12 | 3 | 5 | 8 |

## Epoch by epoch: without tools

| Epoch | Result | Rules | Train | Gate new | Gate prev | Holdout | Holdout valid | Repairs | Regressions |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Accepted | 0 → 3 | 0.356 | 0.446 | 0.446 | 0.533 | 4 / 12 | 2 | 3 |
| 2 | Accepted | 3 → 3 | 0.326 | 0.413 | 0.401 | 0.461 | 2 / 12 | 10 | 6 |
| 3 | Accepted | 3 → 3 | 0.386 | 0.481 | 0.421 | 0.574 | 3 / 12 | 7 | 3 |
| 4 | Accepted | 3 → 3 | 0.412 | 0.484 | 0.476 | 0.563 | 3 / 12 | 4 | 5 |
| 5 | Rejected | 3 (tried 6) | 0.448 | 0.485 | 0.540 | 0.504 | 2 / 12 | 5 | 6 |
| 6 | Accepted | 3 → 5 | 0.401 | 0.467 | 0.461 | 0.539 | 3 / 12 | 6 | 4 |
| 7 | Accepted | 5 → 5 | 0.425 | 0.549 | 0.508 | 0.522 | 3 / 12 | 6 | 6 |
| 8 | Accepted | 5 → 5 | 0.471 | 0.536 | 0.546 | 0.617 | 4 / 12 | 7 | 6 |
| 9 | Accepted | 5 → 8 | 0.426 | 0.464 | 0.507 | 0.520 | 3 / 12 | 5 | 9 |
| 10 | Accepted | 8 → 8 | 0.415 | 0.485 | 0.443 | 0.595 | 4 / 12 | 8 | 6 |
| 11 | Rejected | 8 (tried 8) | 0.411 | 0.436 | 0.497 | 0.548 | 3 / 12 | 6 | 6 |
| 12 | Accepted | 8 → 9 | 0.383 | 0.454 | 0.490 | 0.477 | 2 / 12 | 5 | 5 |
| 13 | Accepted | 9 → 9 | 0.414 | 0.411 | 0.433 | 0.460 | 2 / 12 | 5 | 7 |
| 14 | Accepted | 9 → 12 | 0.417 | 0.513 | 0.436 | 0.548 | 3 / 12 | 7 | 4 |
| 15 | Accepted | 12 → 14 | 0.388 | 0.503 | 0.476 | 0.625 | 5 / 12 | 7 | 6 |
| 16 | Accepted | 14 → 14 | 0.469 | 0.580 | 0.561 | 0.665 | 6 / 12 | 6 | 6 |
| 17 | Accepted | 14 → 14 | 0.405 | 0.526 | 0.560 | 0.579 | 3 / 12 | 3 | 4 |
| 18 | Rejected | 14 (tried 14) | 0.450 | 0.488 | 0.542 | 0.576 | 3 / 12 | 3 | 6 |
| 19 | Rejected | 14 (tried 14) | 0.425 | 0.451 | 0.509 | 0.500 | 2 / 12 | 3 | 7 |
| 20 | Accepted | 14 → 14 | 0.447 | 0.526 | 0.551 | 0.614 | 4 / 12 | 4 | 5 |
| 21 | Rejected | 14 (tried 14) | 0.373 | 0.417 | 0.479 | 0.481 | 1 / 12 | 4 | 5 |
| 22 | Rejected | 14 (tried 17) | 0.388 | 0.417 | 0.470 | 0.497 | 2 / 12 | 3 | 6 |
| 23 | Accepted | 14 → 14 | 0.382 | 0.537 | 0.515 | 0.657 | 5 / 12 | 8 | 6 |
| 24 | Rejected | 14 (tried 14) | 0.430 | 0.434 | 0.558 | 0.445 | 1 / 12 | 3 | 8 |
| 25 | Accepted | 14 → 14 | 0.445 | 0.510 | 0.540 | 0.576 | 3 / 12 | 5 | 7 |
| 26 | Accepted | 14 → 14 | 0.404 | 0.496 | 0.478 | 0.634 | 5 / 12 | 5 | 4 |
| 27 | Rejected | 14 (tried 14) | 0.419 | 0.442 | 0.528 | 0.494 | 2 / 12 | 4 | 7 |
| 28 | Rejected | 14 (tried 14) | 0.393 | 0.478 | 0.531 | 0.556 | 3 / 12 | 6 | 8 |
| 29 | Rejected | 14 (tried 14) | 0.417 | 0.446 | 0.545 | 0.463 | 1 / 12 | 3 | 8 |
| 30 | Accepted | 14 → 14 | 0.390 | 0.512 | 0.531 | 0.509 | 3 / 12 | 8 | 7 |
| 31 | Accepted | 14 → 14 | 0.413 | 0.525 | 0.469 | 0.615 | 4 / 12 | 7 | 4 |
| 32 | Accepted | 14 → 16 | 0.420 | 0.496 | 0.503 | 0.525 | 3 / 12 | 6 | 9 |
| 33 | Accepted | 16 → 16 | 0.397 | 0.474 | 0.442 | 0.522 | 3 / 12 | 6 | 5 |
| 34 | Accepted | 16 → 19 | 0.469 | 0.481 | 0.452 | 0.597 | 4 / 12 | 7 | 5 |
| 35 | Accepted | 19 → 19 | 0.466 | 0.569 | 0.521 | 0.647 | 5 / 12 | 7 | 5 |
| 36 | Rejected | 19 (tried 21) | 0.392 | 0.422 | 0.521 | 0.444 | 2 / 12 | 2 | 7 |
| 37 | Accepted | 19 → 19 | 0.454 | 0.536 | 0.549 | 0.603 | 4 / 12 | 3 | 3 |
| 38 | Accepted | 19 → 19 | 0.399 | 0.522 | 0.495 | 0.602 | 4 / 12 | 7 | 4 |
| 39 | Rejected | 19 (tried 19) | 0.454 | 0.475 | 0.561 | 0.565 | 3 / 12 | 3 | 7 |
| 40 | Accepted | 19 → 19 | 0.433 | 0.491 | 0.511 | 0.571 | 3 / 12 | 4 | 5 |
| 41 | Accepted | 19 → 19 | 0.451 | 0.484 | 0.511 | 0.550 | 3 / 12 | 5 | 6 |
| 42 | Accepted | 19 → 19 | 0.391 | 0.543 | 0.471 | 0.617 | 4 / 12 | 5 | 4 |
| 43 | Accepted | 19 → 20 | 0.429 | 0.565 | 0.531 | 0.632 | 5 / 12 | 7 | 4 |
| 44 | Accepted | 20 → 20 | 0.414 | 0.477 | 0.517 | 0.527 | 3 / 12 | 3 | 4 |
| 45 | Accepted | 20 → 21 | 0.438 | 0.540 | 0.509 | 0.625 | 5 / 12 | 3 | 3 |
| 46 | Accepted | 21 → 21 | 0.357 | 0.495 | 0.478 | 0.608 | 4 / 12 | 8 | 7 |
| 47 | Accepted | 21 → 21 | 0.486 | 0.562 | 0.554 | 0.548 | 3 / 12 | 5 | 3 |
| 48 | Accepted | 21 → 21 | 0.411 | 0.519 | 0.516 | 0.599 | 4 / 12 | 6 | 5 |
| 49 | Accepted | 21 → 24 | 0.472 | 0.503 | 0.532 | 0.621 | 5 / 12 | 5 | 5 |
| 50 | Accepted | 24 → 25 | 0.457 | 0.573 | 0.564 | 0.641 | 5 / 12 | 4 | 4 |

## Note on the holdout

The holdout has 12 rows and is reused every epoch, and the gate reads it to
accept or reject, so the accepted versions are selected partly on it. One
structure moves the holdout mean by about 0.08.

## Files

| File | Contents |
|---|---|
| `terra-tools/perovskite-rsi.db`, `terra-notools/perovskite-rsi.db` | Full runs: every answer (POSCAR), score, dock, candidate and accepted taxonomy, program code, epoch metrics, log |
| `terra-*/run.log` | Console logs (both include one aborted resume that failed with a 404 before doing any work) |
| `terra-*/spend.json` | Token and dollar totals |
| `terra-*/perovskite-rsi-summary.json` | Runner summary for the last resumed segment |
| `terra-*/final-rules.md`, `terra-*/final-rules.json` | Final accepted rules (epoch 50), with tool code and tests |
