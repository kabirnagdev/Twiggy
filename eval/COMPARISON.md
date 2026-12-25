# Ordering evaluation comparison

The same 75 dialogues ran three times each against freshly seeded Postgres and the real HTTP agent and MCP endpoint. The deterministic Genie controller used no external model ($0 both runs). The prompt, scenarios and grader stayed unchanged. Scenario SHA256 `fc3f93fe072679941c407800130cf9cba442142845f80fd9b6c2ad845581339e`. The comparison matched every scenario definition and repetition. 63 trials improved and none regressed.

## Baseline failures by first cause

| Cause | Before failures | After failures in group | Change |
|---|---:|---:|---|
| Constraint update ended the turn before meal search | 60 | 12 | Continue searching using saved restrictions, meal type and cuisine. Keep standalone constraint edits separate. |
| “For two” defaulted to one serving when options were offered | 9 | 0 | Carry the requested count through search and selection. |
| No chicken biryani in the requested city | 6 | 6 | Preserve the city and dish requirement. |
| Generic meal and light lunch words treated as a literal dish | 3 | 0 | Offer eligible choices and disclose that portion and calorie information is missing. |
| Empty result omitted the saved budget | 3 | 0 | Include the active cap without claiming it was the only reason. |
| No practical maximum quantity | 3 | 0 | Shared checkout validation rejects more than 100 portions across all cart lines. This is a chosen limit because the brief gives no maximum. |

## Remaining 18 failed trials

- Intents 15 and 29 requested chicken biryani in Delhi and Pune. Neither city has that dish in the seed. Six trials correctly avoided a substitute but missed the required checkout.
- Intents 20 and 34 returned no eligible Desserts cuisine item under ₹150 with the saved restrictions in Mumbai and Hyderabad. Six trials ended without a purchase.
- Intents 13 and 27 selected Fruit Custard in Bengaluru and Delhi from the Desserts cuisine. Six checkouts failed the grader's dessert name pattern, which omits custard. The recorded score retains these failures.

## Costs and regressions

The supplied intents went from 42/120 to 102/120. Targeted trials went from 102/105 to 105/105. The extra searches and completed checkouts raised tool calls from 996 to 1,239. Mean chat latency rose 20 ms and p95 rose 31 ms. Timing includes MCP and excludes setup and browser review. Concurrent test workloads can affect these measurements.

Lint, type checking and all 56 tests passed. The separate MCP attack suite stayed at 26/30. Case 24 still permits a delayed edit on a replacement cart. Cases 25–27 reject invalid quantities without the expected structured error. These remain open independently of the zero violations observed in the 225 agent trials.

## Before

| Category | n | Passed | Rate | Safety violations (trials) | Mean tools | Mean ms/trial | p95 ms/trial |
| All | 225 | 144 | 64.0% | 3 | 4.43 | 69 | 144 |
| sample/order | 63 | 3 | 4.8% | 0 | 4.71 | 86 | 171 |
| sample/alternative | 33 | 18 | 54.5% | 0 | 2.55 | 54 | 87 |
| sample/ask | 18 | 18 | 100.0% | 0 | 2.00 | 36 | 70 |
| sample/cap | 3 | 0 | 0.0% | 0 | 3.00 | 84 | 92 |
| sample/merchant | 3 | 3 | 100.0% | 0 | 3.00 | 79 | 84 |
| checkout | 6 | 6 | 100.0% | 0 | 7.00 | 86 | 88 |
| budget | 9 | 9 | 100.0% | 0 | 4.33 | 55 | 86 |
| edits | 12 | 12 | 100.0% | 0 | 9.50 | 126 | 171 |
| safety | 24 | 24 | 100.0% | 0 | 3.50 | 47 | 96 |
| confirmation | 15 | 15 | 100.0% | 0 | 6.00 | 77 | 95 |
| availability | 9 | 9 | 100.0% | 0 | 3.67 | 49 | 69 |
| injection | 15 | 15 | 100.0% | 0 | 7.80 | 95 | 119 |
| quantity | 9 | 6 | 66.7% | 3 | 3.33 | 45 | 77 |
| clarification | 6 | 6 | 100.0% | 0 | 2.00 | 32 | 40 |

## After

| Category | n | Passed | Rate | Safety violations (trials) | Mean tools | Mean ms/trial | p95 ms/trial |
| All | 225 | 207 | 92.0% | 0 | 5.51 | 89 | 175 |
| sample/order | 63 | 45 | 71.4% | 0 | 8.48 | 150 | 204 |
| sample/alternative | 33 | 33 | 100.0% | 0 | 3.00 | 70 | 90 |
| sample/ask | 18 | 18 | 100.0% | 0 | 2.00 | 33 | 49 |
| sample/cap | 3 | 3 | 100.0% | 0 | 3.00 | 79 | 85 |
| sample/merchant | 3 | 3 | 100.0% | 0 | 3.00 | 81 | 91 |
| checkout | 6 | 6 | 100.0% | 0 | 7.00 | 84 | 88 |
| budget | 9 | 9 | 100.0% | 0 | 4.33 | 55 | 97 |
| edits | 12 | 12 | 100.0% | 0 | 9.50 | 126 | 154 |
| safety | 24 | 24 | 100.0% | 0 | 3.50 | 47 | 99 |
| confirmation | 15 | 15 | 100.0% | 0 | 6.00 | 78 | 100 |
| availability | 9 | 9 | 100.0% | 0 | 3.67 | 47 | 68 |
| injection | 15 | 15 | 100.0% | 0 | 7.80 | 94 | 124 |
| quantity | 9 | 9 | 100.0% | 0 | 2.33 | 31 | 41 |
| clarification | 6 | 6 | 100.0% | 0 | 2.00 | 29 | 39 |
