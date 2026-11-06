# One-shot baseline: run `val_gpt56`

Split `validation`: 36 inputs x 1 sample(s). Settings: {'max_tokens': 65536, 'thinking': 'high'}, temperature provider default (not set), seed per attempt. Checker 4.1.
Attempts with no answer (API error, never sent) count as invalid with reward 0.

| model | attempts | answered | no answer | truncated | fenced | parse (strict) | parse | valid | valid [95% CI] | pass@k | reward | reward (strict) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| gpt-5.6-sol | 36 | 36 | 0.0% | 0.0% | 0.0% | 100.0% | 100.0% | 0/36 | 0.0% [0.0%, 9.6%] | 0.0% | 0.414 | 0.414 |

## Mean reward-group scores (unevaluated = 0)

| model | file | chemistry | framework | inorganic | molecular | sterics | packing |
|---|---|---|---|---|---|---|---|
| gpt-5.6-sol | 1.000 | 0.894 | 1.000 | 0.986 | 0.869 | 0.703 | 0.045 |

## Most common hard / severe failures (invalid attempts)

**gpt-5.6-sol**: `packing.density` x36, `packing.voids` x22, `sterics.contacts` x11, `chemistry.hydrogens` x5, `chemistry.spacer_identity` x4, `chemistry.charge_balance` x4, `molecular.organic_angles` x4

## Provenance

**gpt-5.6-sol**: statuses {'ok': 36}; model versions {'gpt-5.6-sol': 36}; answers between ['2026-11-06T09:37:01.792476+00:00', '2026-11-06T10:35:51.208338+00:00']; median output tokens (incl. thinking) 10289.0
