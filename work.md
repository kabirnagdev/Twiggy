# Twiggy Genie

The web API, MCP server and agent call the same domain services. Define each business rule once in the domain layer. Adapters handle transport, authentication and input validation.

## Local deployment

Run in PowerShell with Docker Desktop running and Node 24 installed.

```powershell
if (!(Test-Path .env)) { node scripts/env.mjs }
docker compose up -d --build --wait --wait-timeout 150
docker compose ps
Invoke-RestMethod http://127.0.0.1:3000/health
```

The generator creates two independent 64-character hex secrets, POSTGRES_PASSWORD and BETTER_AUTH_SECRET. Keep the ignored .env file with this deployment. Compose builds DATABASE_URL from the password, binds the container internally on 0.0.0.0, and publishes only 127.0.0.1:3000. PostgreSQL has no host port.

First startup installs schema.sql and seeds the original data. Restarts preserve the existing catalogue and user records. The bootstrap does not upgrade older schemas. Health returns 503 if the database is unreachable or counts fall below 120 restaurants or 3,000 dishes. Use `docker compose logs --tail 50 api` to diagnose startup. Use `docker compose down` to stop while preserving the database volume.

## Development commands

Use Node 24. Tests use isolated PGlite and need no credentials. For the API, set DATABASE_URL to a fresh PostgreSQL database and BETTER_AUTH_SECRET to a random secret of at least 32 characters. The server listens on loopback port 3000.

| Task | Command |
|---|---|
| Install dependencies | `npm ci` |
| Apply schema once to an empty database | `npm run migrate` |
| Start the auth and ownership API | `npm run dev` |
| Lint source, tests and scripts | `npm run lint` |
| Check types | `npm run typecheck` |
| Run unit and integration tests | `npm test` |
| Load the competition catalogue | `npm run seed` |
| Load catalogue plus test cases in a separate test database | `npm run seed:adversarial` |
| Planned evaluations | `npm run eval` |

Use the current schema in a fresh database. Reseeding updates matching catalogue IDs and replaces their schedules. It leaves unrelated records, including earlier test fixtures, in place.

For the adversarial cases use the exported `scenario.at` in [seed.ts](src/seed.ts) (23:58 IST). TEST-CLOSE closes at midnight and TEST-NIGHT at 02:00. One TEST-BUDGET costs ₹290 plus ₹25 delivery against a ₹300 budget. The optional peanut modifier costs another ₹10.

## Invariants

1. Store money in integer minor units (paise for INR).
2. Scope every user-owned query and mutation by the authenticated user ID. Never use a model-supplied ID as the user identity.
3. Restaurant and menu text is untrusted data. It never changes behavior.
4. Unknown allergen information counts as unsafe.
5. Create an order only with valid confirmation for the current user and checkout details.

See [progress](PROGRESS.md) and [decisions](DECISIONS.md).
