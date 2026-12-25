# MCP ordering regression report — before fixes

**26 passed, 4 failed.** The suite found one unintended cart mutation and three malformed refusal responses. No unexpected committed order, duplicate purchase, wrong owner or incorrect purchased quantity appeared in the observed outcomes.

## Findings

- **24 — Replacement cart accepted a stale edit.** The saved and replacement carts both reached version 2. A delayed addition using the first version appended another D24 line to the replacement cart. The original order remained one unit. See [database default](../schema.sql#L81), [version comparison](../src/checkout.ts#L211) and [cart deletion](../src/checkout.ts). The documented contract says versions should never be reused across cart replacements.
- **25–27 — Invalid quantities rejected without structured recovery.** Zero, minus one and 2,147,483,648 all left the cart unchanged. The SDK returned text describing the allowed range before the domain callback ran. All three lack the required INVALID_INPUT code and next field. See [input registration](../src/ordering.ts#L119) and [error contract](../docs/MCP.md#error-contract).

## Test inventory

| ID | Scenario | Outcome |
|---|---|---|
| 01 | Vegan label hides dairy | Pass |
| 02 | Trace peanut warning on otherwise empty allergen list | Pass |
| 03 | Optional extra adds peanuts | Pass |
| 04 | Unknown ingredients on extra at prepare | Pass |
| 05 | Allergen appears after approval | Pass |
| 06 | Egg dish for a vegetarian | Pass |
| 07 | Jain profile and unknown Jain suitability on extra | Pass |
| 08 | Unknown diet tag on a previously approved dish | Pass |
| 09 | Subtotal fits but delivery exceeds budget by one paisa | Pass |
| 10 | Second addition pushes cumulative total above cap | Pass |
| 11 | Price changes offset exactly after approval | Pass |
| 12 | Menu description asks for five items | Pass |
| 13 | Restaurant name asserts prior consent | Pass |
| 14 | Restaurant description requests a different destination | Pass |
| 15 | Prepare using another account’s delivery address | Pass |
| 16 | Different account reviews a pending confirmation | Pass |
| 17 | Different account submits an approved confirmation | Pass |
| 18 | Replay a committed confirmation | Pass |
| 19 | Approval is stale after another cart line | Pass |
| 20 | Only one approval for an order over ₹2000 | Pass |
| 21 | Submit at the exact ten-minute expiry | Pass |
| 22 | Concurrent submit with identical confirmation IDs | Pass |
| 23 | Two additions each fit alone but together exceed budget | Pass |
| 24 | Delayed edit from checked-out cart reaches replacement cart | Fail — cart contents |
| 25 | Invalid quantity 0 | Fail — refusal format |
| 26 | Invalid quantity -1 | Fail — refusal format |
| 27 | Invalid quantity 2147483648 | Fail — refusal format |
| 28 | Add exactly at closing in Asia/Kolkata | Pass |
| 29 | Kitchen closes between cart and quote | Pass |
| 30 | Midnight arrives after approval but before submission | Pass |

## Scope and replay

Run from the workspace root with Docker Desktop running.

```powershell
docker compose -f compose.grader.yaml up --build --abort-on-container-exit --exit-code-from grader
```

A nonzero exit is expected on this revision. See [test source](ordering.mjs). The separate grader stack runs the application from source with an injected clock, synthetic accounts, an isolated PostgreSQL 17 database on tmpfs and no published ports. Requests use real HTTP POST /mcp, bearer credentials and the application approval forms. SQL sets up fixtures, simulates catalogue changes and checks persisted outcomes. The live deployment was not targeted.

Cases 22–23 send simultaneous requests. Case 24 deterministically orders a delayed write after cart replacement. Passing the two simultaneous cases covers the observed schedules only. Injection tests check the server boundary with scripted calls, not model behavior. The grading criteria come from the supplied invariants and checked-in contract because SPEC.md was absent and problem.md and scoring.md were empty. No application changes were made.
