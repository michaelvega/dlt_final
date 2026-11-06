# One-shot baseline: run `val_sonnet55`

Split `validation`: 36 inputs x 1 sample(s). Settings: {'max_tokens': 65536, 'thinking': 'high'}, temperature provider default (not set), seed per attempt. Checker 4.1.
Attempts with no answer (API error, never sent) count as invalid with reward 0.

| model | attempts | answered | no answer | truncated | fenced | parse (strict) | parse | valid | valid [95% CI] | pass@k | reward | reward (strict) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| claude-sonnet-5-5 | 36 | 36 | 0.0% | 0.0% | 100.0% | 0.0% | 100.0% | 3/36 | 8.3% [2.9%, 21.8%] | 8.3% | 0.492 | 0.000 |

## Mean reward-group scores (unevaluated = 0)

| model | file | chemistry | framework | inorganic | molecular | sterics | packing |
|---|---|---|---|---|---|---|---|
| claude-sonnet-5-5 | 1.000 | 0.975 | 1.000 | 0.992 | 0.948 | 0.972 | 0.205 |

## Most common hard / severe failures (invalid attempts)

**claude-sonnet-5-5**: `packing.density` x33, `packing.voids` x8, `molecular.organic_angles` x3, `chemistry.spacer_identity` x1, `chemistry.charge_balance` x1, `sterics.contacts` x1, `chemistry.hydrogens` x1

## Provenance

**claude-sonnet-5-5**: statuses {'ok': 36}; model versions {'claude-sonnet-5-5': 36}; answers between ['2026-11-06T09:36:14.694107+00:00', '2026-11-06T10:43:59.059257+00:00']; median output tokens (incl. thinking) 10996.5
