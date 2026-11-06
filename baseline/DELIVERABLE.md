# One-Shot Baseline: Frontier LLMs vs. the Checker

**Author:** Austin Chan
**Milestone:** Build baseline one-shot evaluation pipeline using GPT-5.6-sol and Claude Sonnet
**Date:** November 6, 2026

## Purpose

Our project trains a model to generate valid 2D perovskite structure files (POSCARs) with SFT and then RSI. To show
that this training is worth it, we need a reference point. How well do the strongest general-purpose models do on the
exact same task, with no training and no help?

This branch answers that question. It adds a pipeline that sends each validation prompt to a frontier model once and
scores the answer with our own `sft_data/checker.py`. The numbers in this document are the baseline that our trained
models will be compared against.

## What was added

| Path | What it is |
|---|---|
| `baseline/run_baseline.py` | The pipeline. It sends prompts, saves answers, enforces request and cost limits, then scores and reports. |
| `baseline/test_run_baseline.py` | Offline tests for the Gemini path (47 checks, no network). |
| `baseline/test_paid.py` | Offline tests for the GPT and Claude paths (120 checks, no network, fake keys). |
| `baseline/results/` | The scored runs for this deliverable (answers, token counts, per-check scores and reports). |
| `agent/environment.yaml` | Adds the packages the checker needs (pymatgen, rdkit, ase and others), the Anthropic and Google clients for pydantic-ai, and `psutil` for stopping runs cleanly. |

## How it was done

**The setup is one-shot.** Each model gets the exact user prompt from `sft_data/validation.jsonl`, which is the same
prompt our SFT and RSI models see. There is no system prompt, no examples, no feedback and no second try. Each of the
36 validation inputs gets one answer per model, so the score is pass@1.

**All models run with the same settings.** Thinking is set to "high" and the output limit is 65,536 tokens (thinking
included). Temperature is left at each provider's default. Claude Sonnet 5.5 uses adaptive thinking with high effort.
GPT-5.6-sol uses the Responses API with high reasoning effort. Gemini 3.6 Flash ran on Google's free tier.

**Scoring uses our own checker.** Every answer goes through `evaluate.Evaluator`, the same code that will score our
trained models. We score each answer two ways. "Strict" scores the text exactly as the model returned it.
"Extracted" takes the POSCAR out of a markdown code block first, if the model used one. That way, wrapping the file in
markdown is counted separately from a real structural failure. No other repairs are made, because a baseline that
fixes the model's output is no longer a baseline.

**Failures are kept, not hidden.** If a request fails or is never sent, the attempt stays in the results and scores
0. A request that got no answer at all (for example, the provider was overloaded) can be sent again later. An answer
is never thrown away and redrawn, however bad it is.

**Spending is capped.** GPT and Claude are billed per token, so the pipeline refuses to call them unless a request
limit and a dollar budget are both given. Before every paid request, it adds up what has already been spent and the
worst-case cost of the next request. If that total would go over the budget, it stops. The SDKs' own automatic retries
are turned off, so no request is ever sent without being counted. API keys are read only from the git-ignored `.env`
file and are scrubbed from every log. A single command (`run_baseline.py stop --run <name>`) ends a run at any time.

## Results

36 validation inputs, one attempt each. "Valid" means the structure passes every hard check in `checker.py`. Reward is
the checker's 0 to 1 score, where attempts with no answer count as 0.

| Model | Answered | Valid | Mean reward | Mean reward (strict) | Cost |
|---|---|---|---|---|---|
| Claude Sonnet 5.5 | 36 / 36 | 3 / 36 (8.3%) | 0.492 | 0.000 | $4.78 |
| GPT-5.6-sol | 36 / 36 | 0 / 36 (0%) | 0.414 | 0.414 | about $7.56 |
| Gemini 3.6 Flash (free tier, partial) | 22 / 36 | 0 / 36 (0%) | 0.190 | 0.169 | $0 |
| Reference structures (sanity check) | 36 / 36 | 36 / 36 (100%) | 0.999 | 0.999 | n/a |

The last row scores the real experimental structures. It shows the checker accepts correct answers, so a low score
reflects the model's answer and not a broken checker.

Mean score per check group (0 to 1, higher is better):

| Model | File | Chemistry | Framework | Inorganic | Molecular | Sterics | Packing |
|---|---|---|---|---|---|---|---|
| Claude Sonnet 5.5 | 1.000 | 0.975 | 1.000 | 0.992 | 0.948 | 0.972 | 0.205 |
| GPT-5.6-sol | 1.000 | 0.894 | 1.000 | 0.986 | 0.869 | 0.703 | 0.045 |

A few details worth knowing:

- **Packing is where both paid models fail.** `packing.density` fails in 33 of 36 Claude answers and all 36 GPT answers.
  `packing.voids` comes next. Almost everything else passes.
- **Claude wraps every answer in a markdown code block.** Scored strictly, every Claude answer fails to parse, which
  is why its strict reward is 0. Once the block is extracted, it is the strongest of the three. GPT returns a plain
  POSCAR every time.
- **The three valid Claude structures** are for validation inputs 411, 420 and 630.
- **Both paid runs finished cleanly.** Every request got an answer on the first try. Nothing was cut off at the token
  limit and nothing had to be resent. Median time per answer was about 90 seconds, with around 10,000 to 11,000 output
  tokens (mostly thinking).
- **Cost** is computed from the recorded token counts at list prices: $2 / $10 per million input / output tokens for
  Sonnet 5.5 and $4 / $20 for GPT-5.6-sol. The budget guard used a more cautious $5 / $30 for GPT.
- **Gemini is still running** on the free tier, which allows only a limited number of requests per day. These numbers
  are a snapshot with 14 inputs still unanswered, and those count as 0. Across the 22 answers it did give, its mean
  reward is 0.31 and none are valid, so it is behind both paid models either way. The run ends by November 8, and
  `results/val_gemini36` will be updated then.

## What this means for the project

General-purpose frontier models are not good at this task. The best one produced a fully valid structure 8% of the
time, and the other two produced none. This is the gap our trained models are meant to close, and it makes the
comparison meaningful. Even a modest valid rate from our SFT model would be a clear improvement over the frontier
baseline.

The scores also show where the difficulty is. The models handle file format, chemistry and the inorganic framework
almost perfectly. What they get wrong is the 3D packing of the organic spacers between the layers, which shows up as
the wrong density or as empty voids. This lines up with the purpose of RSI. The checker gives specific packing
feedback, and that feedback is exactly what these models never get in a one-shot setting.

Two practical points carry over to later work. First, output formatting matters. Strict and extracted scores
should both be reported, since a model can look broken only because of markdown. Second, the per-check scores in
`results/*/rows.jsonl` can be used to compare our trained models check by check, not only by overall reward.

## How to reproduce

The results are already in `baseline/results/`, so nothing needs to be rerun to read them. To score or rerun:

```bash
conda env create -f agent/environment.yaml && conda activate perovagent
# put GOOGLE_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY in procept-foundry/.env (git-ignored)

# offline tests (no network, no cost)
python baseline/test_run_baseline.py
python baseline/test_paid.py

# a full paid run (billed!) with a hard request limit and dollar budget
python baseline/run_baseline.py generate --run val_sonnet55 --models claude-sonnet-5-5 \
    --allow-paid --total-max 60 --max-cost 12

# score and report (offline, free)
python baseline/run_baseline.py score --run val_sonnet55
python baseline/run_baseline.py report --run val_sonnet55
```

New runs are written to `baseline/runs/<name>/`, which is git-ignored. Copy a finished run into `baseline/results/`
to share it.

## Use of AI tools

Claude was used as a coding assistant to write boilerplate for the pipeline and to connect the pieces (provider
clients, request and cost limits, the checker, and the reports). All of this followed the team's existing designs,
requirements and deliverables. The experimental design, the decisions about what to run, and the review of the code
and results were done by the author, Austin Chan.
