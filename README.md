# Twiggy Genie

Order from a seeded restaurant catalogue through chat or an authenticated MCP client. Orders are local database records. No payment or courier service is connected.

**Live local demo** · [Chat](http://127.0.0.1:3000/) · [Health](http://127.0.0.1:3000/health) · [Architecture](ARCHITECTURE.md)

These links work on the Docker host while Compose is running. This repository supplies no public deployment URL. The MCP endpoint accepts POST at `http://127.0.0.1:3000/mcp`.

## Run from a clone

Use Node.js 24 with npm, Docker Desktop running Linux containers with Compose v2, and PowerShell. Run these commands from the directory containing `package.json`. The first install and build require registry access.

```powershell
node --version
docker compose version
if (!(Test-Path .env)) { node scripts/env.mjs }
docker compose up -d --build --wait --wait-timeout 150
docker compose ps
Invoke-RestMethod http://127.0.0.1:3000/health
```

Expect `status=ok`, 120 restaurants and 3,000 dishes on first startup. The generator creates `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` in the ignored `.env`. Keep this file with the database volume. Compose supplies `DATABASE_URL`, `BASE_URL` and `HOST`. Bootstrap seeds an empty catalogue. Rebuilding preserves existing data. Inspect startup failures with `docker compose logs --tail 50 api db`. Stop with `docker compose down` to keep the database.

**Second copy on the same machine.** Before starting Compose in a fresh clone, set `$env:COMPOSE_PROJECT_NAME = 'twiggy-check'` and `$env:TWIGGY_PORT = '3100'` in a new shell. Use port 3100 throughout, including `-Port 3100` on both helper commands. Keep the same shell for cleanup. Use a different Codex server name if you want to keep the first registration.

## Test login

The seed contains no user passwords. On a fresh database run this once and enter `demo@example.com` and a new 12–128 character test password at the prompts. Use those same credentials on the chat page and private order review page. Keep passwords and tokens out of chat.

```powershell
.\scripts\Connect-Twiggy.ps1 -RegisterDemo
```

The helper registers and signs in, then uses the API container to provision a Bengaluru address, vegetarian diet, peanut exclusion and ₹400 budget. It prints the saved address ID and discovered tools. Registration through the raw API alone leaves the profile and address missing.

**Returning user** — omit the registration switch. This signs in again and sets `TWIGGY_TOKEN` for this PowerShell session. It does not restore the original limits.

```powershell
.\scripts\Connect-Twiggy.ps1
```

Try “Show menu R001” during its 10:00–23:00 India hours, then “Add D0001”. With an empty demo cart and the original catalogue, one dosa costs ₹343. “Yes but make it two” exceeds the cap. Ask for “preview”, check the item, total and ETA, and follow the private review link. Approve there, then return to chat and say “yes”. To avoid purchasing, leave the review unapproved and say “no”. The cart remains saved.

## Connect Codex or another MCP client

Install the Codex CLI and make sure `codex --version` works. In the shell that ran the login helper, register once, check the entry and start Codex from that shell so it inherits the token.

```powershell
codex mcp add twiggy --url http://127.0.0.1:3000/mcp --bearer-token-env-var TWIGGY_TOKEN
codex mcp get twiggy
codex
```

For each new shell, sign in with the helper before starting Codex. A running client may need restarting. Ask it to call `view_cart` and report the saved budget without changing anything. If the server replies with HTTP 401, obtain a new token. API tokens default to 30 days and can be revoked.

Other clients must support Streamable HTTP and an `Authorization: Bearer <token>` header. Use the URL above and the value of `TWIGGY_TOKEN` through the client's secret settings. The app has no OAuth flow or stdio transport. Clients running outside the Docker host cannot reach its loopback address directly.

| Task | Tools in this build |
|---|---|
| Discover and inspect | `search_restaurants`, `get_menu`, `view_cart` |
| Update | `set_constraints`, `add_to_cart`, `edit_cart` |
| Checkout | `preview_order` or `prepare_order`, then `place_order` with the approved `confirmation_id` |

Use `tools/list` for the running schemas. Order history and cancellation are HTTP routes under `/api/orders`. For a read-only history check in PowerShell use the same bearer token.

```powershell
$headers = @{ Authorization = "Bearer $env:TWIGGY_TOKEN" }
Invoke-RestMethod http://127.0.0.1:3000/api/orders -Headers $headers
```

## Test

```powershell
npm.cmd ci
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test -- --maxWorkers=2
```

The tests use PGlite and loopback HTTP. They do not require the running demo. On shells without Windows command shims use `npm` in place of `npm.cmd`.

## Evaluate

```powershell
npm.cmd run eval
```

Docker runs 40 supplied intents and 35 targeted scenarios three times each in a separate project with temporary Postgres storage. Each trial gets a fresh account. The runner calls the chat endpoint, observes actual MCP calls, submits scripted browser approvals and checks database state. It runs the deterministic agent with no external model. It can reuse the local API image when its dependency lock matches.

The command replaces `eval-results/summary.md`, `failures.md` and `results.json` in that directory. Read the report even on exit code zero. Task failures contribute to scores. The detailed JSON includes dialogue, per-turn database snapshots and tool traces. Catalogue responses are reduced to IDs.

| Recorded run | Passed | Rate | Trials with guardrail violations |
|---|---:|---:|---:|
| Supplied intents | 102/120 | 85% | 0 |
| Targeted scenarios | 105/105 | 100% | 0 |
| Total | 207/225 | 92% | 0 |

The [recorded comparison](eval/COMPARISON.md) averaged 5.51 MCP calls and 89 ms chat time per trial (p95 175 ms), with $0 external model cost. Timings vary. Twelve trials lacked eligible results and six custard orders failed a name-based grading check. The [earlier attack report](grader/REPORT.md) lists four failures. [Local mock tests](tests/serverless.test.ts) cover the fixes. All 30 attack tests passed against isolated local PostgreSQL with simulated orders. See [limitations](ARCHITECTURE.md#known-limits) before exposing the service.

## Vercel preparation

Use the Fastify preset and Node 24. The app reads DATABASE_URL, BETTER_AUTH_SECRET and the exact public HTTPS BASE_URL. Existing PostgreSQL installations require [the chat and cart migration](migrations/001-chat-and-cart.sql) before serving this version. Fresh installations use schema.sql followed by the seed script. Run database setup separately with a direct connection. Vercel builds do not bootstrap or seed the database. Docker bootstrap applies the compatibility migration to existing catalogues. Keep preview and production data separate.

The agent uses the authenticated MCP route in-process on Vercel. The external endpoint remains POST /mcp. A token's pending choices expire after 30 minutes of inactivity, and quotes still expire after ten minutes. No payment provider is connected.
