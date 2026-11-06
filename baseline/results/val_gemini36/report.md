# One-shot baseline: run `val_gemini36`

Split `validation`: 36 inputs x 1 sample(s). Settings: {'max_tokens': 65536, 'thinking': 'high'}, temperature provider default (not set), seed per attempt. Checker 4.1.
Attempts with no answer (API error, never sent) count as invalid with reward 0.

| model | attempts | answered | no answer | truncated | fenced | parse (strict) | parse | valid | valid [95% CI] | pass@k | reward | reward (strict) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| google:gemini-3.6-flash | 36 | 22 | 38.9% | 0.0% | 9.1% | 55.6% | 61.1% | 0/36 | 0.0% [0.0%, 9.6%] | 0.0% | 0.190 | 0.169 |

## Mean reward-group scores (unevaluated = 0)

| model | file | chemistry | framework | inorganic | molecular | sterics | packing |
|---|---|---|---|---|---|---|---|
| google:gemini-3.6-flash | 0.611 | 0.367 | 0.481 | 0.404 | 0.315 | 0.428 | 0.140 |

## Most common hard / severe failures (invalid attempts)

**google:gemini-3.6-flash**: `packing.density` x18, `not_attempted` x13, `chemistry.spacer_identity` x10, `chemistry.hydrogens` x10, `chemistry.charge_balance` x10, `molecular.organic_angles` x7, `framework.octahedra` x7, `framework.corner_sharing` x7, `framework.orientation_100` x7, `sterics.contacts` x6

## Provenance

**google:gemini-3.6-flash**: statuses {'ok': 22, 'api_error': 1, 'not_attempted': 13}; model versions {'gemini-3.6-flash': 22}; answers between ['2026-11-05T06:57:09.665808+00:00', '2026-11-06T08:48:57.198504+00:00']; median output tokens (incl. thinking) 15907.0
