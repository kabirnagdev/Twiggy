# Twiggy Genie

[Try Twiggy](https://twiggy-eight-pi.vercel.app/) · [Architecture](ARCHITECTURE.md) · [Environment variables](.env.example)

[![Architecture diagram of kabirnagdev/twiggy](https://gitdiagram.com/kabirnagdev/twiggy/diagram.png)](https://gitdiagram.com/kabirnagdev/twiggy?utm_source=readme&utm_medium=picture)

Browse 120 restaurants and 3,000 dishes across six Indian cities, or tell Genie what you want. Try **“Something spicy under ₹300, no peanuts.”** You can also use the same catalog and cart from a signed-in MCP client.

Orders are simulated. No money changes hands and no food gets delivered.

## Try it in a browser

1. Choose **Create account**. Use a test email and a unique 12–128 character password. There is no shared login. The seed contains restaurants and dishes only.
2. Enter a test address, pick a city and set your diet, allergies and optional budget. Confirm with your password. Delivery times use an approximate location in the selected city.
3. Open **Explore** or **Genie**. A search like “under ₹300” applies once. The saved budget is a limit per order, including delivery.
4. Select **Review order**. Open the approval link in a separate tab, sign in and check the items, total, delivery address and ETA. Above ₹2,000 the page asks twice.
5. Return to Genie and choose **Place order** or say **yes**. Open **Account → My orders** to check progress or cancel while the order is still placed.

## Run locally

Use Node.js 24, npm and Docker Compose v2 with Linux containers. From the project root in PowerShell, run

```powershell
npm.cmd ci
if (!(Test-Path .env)) { node scripts/env.mjs }
docker compose up -d --build --wait --wait-timeout 150
Invoke-RestMethod http://127.0.0.1:3000/health
```

Open [localhost](http://127.0.0.1:3000/). The first start creates the schema and loads the catalog. Health should report 120 restaurants and 3,000 dishes. The generator writes local secrets to the ignored `.env`. Keep it with the database volume. Use `docker compose down` to stop the app.

### Local test login

For a preconfigured profile, run the helper once against the local Docker setup. Enter `demo@example.com` and choose your own test password. The helper creates a vegetarian profile in Bengaluru with a peanut exclusion and a ₹400 budget. It sets `TWIGGY_TOKEN` in the current shell.

```powershell
.\scripts\Connect-Twiggy.ps1 -RegisterDemo
```

On later runs use `.\scripts\Connect-Twiggy.ps1` without the registration flag. Local accounts and hosted accounts are separate.

## Connect an MCP client

Client tokens expire in seven days and work only on MCP. Sign in again for a fresh 24-hour web session after upgrading. Legacy tokens work only on MCP until expiry or revocation. Each account can start up to ten sessions and tokens combined per rolling hour. MCP permits 120 requests per account per minute per server instance, including Genie tool traffic. This limit resets on restart and is not a global spending cap.

The endpoint is `POST /mcp` over Streamable HTTP. It accepts a per-user bearer token. For a hosted account use **Account → MCP tokens** to create or revoke one. Copy the new value privately when it appears. Never put it in chat or a tracked config file.

With the local helper and Codex CLI installed, run

```powershell
codex mcp add twiggy --url http://127.0.0.1:3000/mcp --bearer-token-env-var TWIGGY_TOKEN
codex mcp get twiggy
codex
```

For the hosted app use `https://twiggy-eight-pi.vercel.app/mcp` and its own token. Other clients need custom bearer-header support. There is no OAuth or stdio endpoint. Start with `view_cart` to get your saved address ID and constraints.

| Task | Tools |
| --- | --- |
| Find food | `search_restaurants`, `get_menu` |
| Manage the cart | `add_to_cart`, `view_cart`, `edit_cart` |
| Tighten saved restrictions | `set_constraints` |
| Review | `preview_order` or its alias `prepare_order` |
| Submit | `place_order` accepts only `confirmation_id` |
| Follow an order | `track_order`, `cancel_order` take `order_id` |

A quote expires after ten minutes. Changes to the cart, prices, profile or address can invalidate it. The server checks the quote again at submission. A model cannot approve the order with its bearer token.

### Evaluation endpoint

`POST /api/eval/token` returns 403 in the deployed app and normal local runs. Only isolated test builds can issue or accept evaluation tokens. Public MCP clients need a registered account and a personal token. Graders that require anonymous token issuance will need the isolated test setup.

## Tests and evaluation

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test -- --maxWorkers=2
npm.cmd run test:browser
docker compose -f compose.grader.yaml up --build --abort-on-container-exit --exit-code-from grader
docker compose -f compose.grader.yaml down
npm.cmd run eval
```

The browser test uses Edge on Windows or an installed Chrome, a temporary database and a local server. Screenshots go to `eval-results/ui/`. The grader and eval use disposable Docker databases. Eval runs 40 supplied intents and 35 additional scenarios three times each and checks database rows and tool calls. Read `eval-results/summary.md` and `eval-results/failures.md` even when the command exits successfully.

| Local check | Result |
| --- | --- |
| Regression suite | 63/63 |
| MCP and security grader | 64/64 |
| Supplied intents | 102/120 |
| Additional trials | 105/105 |
| Combined eval | 207/225 (92%), zero recorded guardrail violations |

The deterministic controller uses no paid model. Twelve failed trials found no matching local dish. Six ordered Fruit Custard, which the dessert grader did not recognize. The [previous grader report](grader/REPORT.md) documents the original failures.

## Deployment and limits

Use the Fastify preset with Node 24. Set `DATABASE_URL`, a stable `BETTER_AUTH_SECRET` of at least 32 characters, and `BASE_URL` matching the exact public HTTPS origin. Vercel does not bootstrap the database.

For a fresh dedicated database only, use a direct TLS connection and run `npm run migrate` once, then `npm run seed`. For an existing installation, apply only missing migrations in order. See [001](migrations/001-chat-and-cart.sql) and [002](migrations/002-vegan.sql). Docker handles these on startup. Do not replay the full schema on existing data.

- Allergy checks cover structured ingredients, possible traces and selected extras. Unknown allergen data blocks checkout. The seed lacks sesame verification.
- Vegan restrictions block ordering because the catalog does not certify vegan ingredients. Food images illustrate cuisines only.
- Simulated orders advance one stage per elapsed minute when checked. There is no background courier service.
- Browser sessions are held in memory. Refreshing requires signing in again. The cart and profile remain in PostgreSQL.

## AI usage log

I used Codex for implementation, code review, browser tests, debugging the Vercel entry point and writing documentation. The cuisine images were generated with an image model. Genie processes messages locally with deterministic rules. It never calls a paid AI provider. Public traffic still uses hosting and database resources.
