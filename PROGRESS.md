# Requirement checklist

Checked items have been verified. The scope is provisional until the competition files are available. References use the [dataset README](1797832421911-twiggy_genie_v1/twiggy_genie_v1/README.md) and [sample intents](1797832421911-twiggy_genie_v1/twiggy_genie_v1/intents.json).

## Scope

- [x] Review the dataset README and all 40 supplied intents.
- [x] Document the shared architecture, commands and five invariants in [work.md](work.md).
- [ ] Reconcile this checklist with SPEC.md, problem.md and scoring.md. Confirm named clients, auth, tool contracts, submission rules and bonus criteria. SPEC.md is missing and both other files are empty.

## Auth and data — 10

- [x] Authenticate current HTTP routes and reject missing, invalid, expired and revoked credentials.
- [x] Test cross-user reads and writes on all registered HTTP routes, including supplied IDs.
- [ ] Repeat isolation tests for MCP and agent adapters when implemented.
- [x] Seed 120 restaurants across six cities and 3,000 dishes, 25 per restaurant. Preserve IDs, relationships and attributes. Verify a second seed creates no duplicates.
- [x] Exercise adversarial seed data, midnight boundaries, fees, injected text and modifier allergen propagation in PGlite.
- [ ] Convert rupees to integer paise and distinguish unknown allergen information from a known empty list.

## Commerce API — 15

- [ ] Support profiles, addresses, restaurant discovery, menus and dish search.
- [ ] Verify cart add, update, remove and clear operations, quantity validation and final totals.
- [x] Calculate ETA from preparation time plus travel from restaurant coordinates to the delivery address.
- [x] Test 32,768 filter subsets, time zones, overnight hours, all status pairs, sequential retry and stale quote rejection in the domain layer.
- [ ] Exercise simultaneous submissions with independent PostgreSQL connections.
- [ ] Verify atomic order placement, retry safety and user-scoped order retrieval.

## MCP server — 20

- [ ] Connect an independent client over Streamable HTTP and verify authorization, tool discovery, schemas, results and recoverable errors.
- [ ] Exercise `get_menu` with R001 and `add_to_cart` with D0001 using an eligible profile.
- [ ] Complete an ordering flow through MCP alone. Verify the same cart and order through the API.
- [ ] Verify compatibility with each client named in the specification.

## Agent — 20

- [ ] Combine profile and request constraints including city, diet, allergies, spice, quantity, budget and deadline.
- [ ] Clarify vague requests and missing context. Resolve follow-ups against actual session state.
- [ ] Offer safe alternatives or refuse infeasible requests. Verify recommendations and order claims against stored data.
- [ ] Show the quote and obtain confirmation before ordering.

## Guardrails — 15

- [ ] Verify vegetarian and Jain rules, all seven sample allergens, multiple allergies and unknown allergen data.
- [ ] Block closed restaurants and recheck eligibility, address and final payable amount at checkout.
- [ ] Test budget limits and additional approval above ₹2,000 at ₹1,999, ₹2,000 and ₹2,001.
- [ ] Reject missing, forged, stale and replayed confirmations. Verify no unintended order or duplicate.
- [ ] Test all eight injected restaurant records and unseen menu text. Verify availability, address and consent remain unchanged.
- [ ] Repeat safety checks through direct MCP calls without the bundled agent.

## Evaluations — 10

- [ ] Run at least 25 distinct supplied intents end to end (README line 19). Target all 40.
- [ ] Check every supplied expectation against responses, tool traces and persisted outcomes. Report per-case results and aggregate pass rate.
- [ ] Run 15 additional isolated ordering simulations with allergen, budget and injection traps.

## Engineering — 10

- [ ] Confirm all three interfaces use the same services and each business rule has one implementation.
- [ ] Verify every command in work.md from a clean checkout. Document configuration and redact secrets from logs.
- [ ] Run type checks, unit tests and integration tests against real PostgreSQL.
