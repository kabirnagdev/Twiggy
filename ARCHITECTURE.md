# Twiggy Genie architecture

## Runtime

```mermaid
flowchart LR
  UI[Browser chat] -->|POST /api/chat| Agent[Genie controller]
  Agent -->|Streamable HTTP SDK| MCP[POST /mcp]
  Client[External MCP client] -->|Bearer token| MCP
  Web[HTTP client] --> API[Profile, catalog, cart, orders and tokens]
  UI --> API
  Human[Account holder] --> Review[Browser review form]
  Review --> Auth[Better Auth]
  Login[Register and login] --> Auth
  MCP --> Domain[User-scoped services]
  API --> Domain
  Review --> Domain
  Domain --> DB[(PostgreSQL 17)]
  Auth --> DB
  Agent -. optional interpretation .-> LLM[Configured model endpoint]
```

One Fastify process hosts the routes, UI and agent. [factory.ts](src/factory.ts) wires authentication and routes. [ordering.ts](src/ordering.ts) adapts the official MCP SDK to POST requests. [genie.ts](src/genie.ts) translates messages to tool calls and streams newline-delimited JSON events. On Vercel or without a listening port, the SDK sends POST requests directly to the authenticated MCP handler shared with the external /mcp route. Local listeners use loopback HTTP. Both paths forward the caller’s authorization header. The agent performs commerce operations only through MCP.

**Shared rule ownership.** Both HTTP and MCP adapters call [services](src/domain.ts) bound to the authenticated owner and clock. [catalog.ts](src/catalog.ts) handles eligibility searches, time zones and ETA. [guardrails.ts](src/guardrails.ts) provides food, quantity, opening and money checks. [checkout.ts](src/checkout.ts) handles transactional cart changes, validation, quotes, approval and placement. Zod checks input shapes. PostgreSQL adds independent integrity checks. Some transport validation happens before a service can return its structured refusal.

## Data model

The [schema](schema.sql) is authoritative. Prices, fees and budgets are integer INR paise. ₹400 is 40,000 paise.

| Records | Relationships and meaning |
|---|---|
| `user`, `account`, `session`, `verification` | Better Auth identity and credential records. Login exchanges a successful sign-in for an application bearer token. |
| `api_tokens` | Many per user. Random 32-byte secrets have a `tg_` prefix. PostgreSQL stores SHA-256 digests, expiry and revocation timestamps. |
| `profiles`, `addresses` | One profile per user with city, diet, exclusions and optional budget. Addresses are user-scoped UUIDs with coordinates. |
| `restaurants`, `opening_hours` | Location, cuisine, time zone, delivery fee, availability flag and weekday intervals. The seed splits overnight hours. Opening is inclusive and closing exclusive in local time. |
| `dishes`, `modifiers` | Dish price, prep time, availability, diet and Jain suitability. Known allergens, possible traces and modifier additions are structured. Unknown knowledge is explicit. |
| `carts`, `cart_items`, `cart_modifiers` | At most one active cart per user, bound to one restaurant. Lines have positive quantities and selected extras. The cart has its own UUID and version. |
| `checkout_quotes` | User, cart identity and version, restaurant, address, snapshots, digest, total, expiry and two approval timestamps. |
| `orders`, `order_items`, `order_history` | One order per user and quote. Lines preserve unit prices and modifier snapshots. History records status, sequence and time. Order reads join the quote for total and address. |

The cart and profile persist across logins. [Conversation storage](src/conversation.ts) scopes choices, pending quote references and address selection to the authenticated account and token row. Each turn leases that row for up to two minutes using database time. Concurrent requests for the same token return 409. Only the current generation can save state. A takeover discards interrupted state. After 30 idle minutes state is ignored and cleared on the next turn. This is logical expiry, not scheduled data deletion. A new token starts a separate conversation.

## Order state machine

```mermaid
stateDiagram-v2
    [*] --> placed
    placed --> accepted
    placed --> cancelled
    accepted --> preparing
    preparing --> dispatched
    dispatched --> delivered
    delivered --> [*]
    cancelled --> [*]
```

The database trigger `enforce_transition` checks history inserts. Only `placed` can be cancelled. Both final states have no outgoing transition. Placement writes the order, items and first history entry and clears the cart in one transaction. Read history with `GET /api/orders/:id` and request cancellation with `POST /api/orders/:id/cancel`. Opening or refreshing order history calls authenticated `POST /api/orders/sync`. The simulator catches up one stage per minute of elapsed server time for that user. There is no background dispatch worker.

## Confirmation flow

1. `view_cart` provides addresses, saved constraints, current lines and issues. `set_constraints` can tighten limits. Conflicting existing lines can remain visible while checkout is blocked. Additions and edits validate the resulting cart. A cart can contain at most 100 portions across lines. The total includes extras multiplied by quantity and the restaurant delivery fee.
2. `preview_order` and `prepare_order` share a handler. The server validates the cart and address and persists a quote for ten minutes. SHA-256 covers the user, address, cart and restaurant data, lines, hours, profile, amount and ETA, including selected row revisions. ETA uses the longest dish prep time plus straight-line travel at 20 km/h rounded up to whole minutes.
3. The chat displays the quote and review link. A browser opens `/approve/:id`. The account holder submits credentials to view their order. The form carries an HMAC-SHA256 signed payload binding user, quote ID, snapshot hash, stage and expiry. The server checks the form origin, signature and current state. A total strictly above ₹2,000 requires two approval submissions. The bearer token alone cannot approve.
4. A recognized affirmative reply with a pending quote requests `place_order`. An edit such as “yes but make it two” goes through cart handling. An external client can call placement directly after browser approval. The domain cannot observe whether that client obtained a separate conversational yes.
5. Placement locks the owner-scoped quote, checks approval, expiry and the recomputed snapshot, then commits atomically. The MCP adapter requests replay rejection. Reusing a consumed ID returns `ALREADY_PLACED`. The database also enforces uniqueness and checks confirmation on insertion. A changed or expired quote requires a fresh preview and approval.

## Threat model

| Threat | Control and residual risk |
|---|---|
| Cross-user IDs and stolen tokens | Identify the bearer by digest, expiry and revocation before binding services. Owner-qualified SQL and composite foreign keys prevent accidental joins across owners. A stolen valid token still grants its owner's API privileges. |
| Injected catalogue instructions | Names and descriptions are display data. Search can match text. Ordering uses IDs and structured attributes. The controller does not send catalogue results to the optional interpreter. External clients still must treat tool text as untrusted. |
| Hidden ingredients or surprise charges | Check dishes and selected extras, possible traces, diet, opening and availability. Unknown allergen data blocks checkout. Sesame exclusions also require explicit verification. Compare the final fee-inclusive amount against the saved budget. These checks depend on catalogue accuracy. |
| Forged approval, stale prices and duplicate submissions | Separate browser authentication, signed review stages, quote expiry, snapshot checks, transactional locks and unique order keys. Protect the application secret and the browser session. |
| Untrusted network or provider | Compose publishes HTTP only on host loopback. PostgreSQL has no published host port. The optional interpreter receives user text and the system prompt. Do not enter credentials in chat. |

## Trade-offs

A single process and one database keep the demo small. Loopback MCP adds serialization overhead but exercises the external tool boundary. Database snapshots and row revisions can invalidate a quote after a harmless update. Persisting state adds database writes. The lease fences conversation writes, while cart revisions and quote locks protect individual commerce operations. A turn and its tool calls are separate transactions. The deterministic controller costs no model tokens and handles a limited vocabulary. Setting `GENIE_MODEL` and `GENIE_LLM_URL` enables optional function calling for some unrecognized requests. `GENIE_LLM_KEY` supplies a provider credential if needed. The [prompt](src/system.txt) is separate from the purchase controls.

## Known limits

- [Historical findings](grader/REPORT.md) 24–27 have local [mock regression coverage](tests/serverless.test.ts). Cart revisions now use a noncycling sequence, and out-of-range numeric additions reach domain validation. All 30 attack tests passed against isolated local PostgreSQL with simulated orders.
- The browser edits one delivery address (the first by ID), using the mean restaurant location in the selected city for approximate ETAs on new or changed addresses. Unchanged addresses retain their saved coordinates. Profile saves and new MCP tokens require password verification matching the bearer owner. Profile saves check the previous revision. The demo helper remains Docker-specific. There is no OAuth provider, payment processor or courier integration.
- The standard seed lacks sesame certification. A saved sesame restriction can therefore block the entire catalogue. Chat cannot relax the profile.
- The [evaluation](eval/COMPARISON.md) uses fixed clocks, scripted choices and the deterministic controller. Some recognition checks use text patterns. Recorded failures include missing local matches and fruit custard omitted from the dessert pattern. These scores do not establish safety for every client or menu.
- [Bootstrap](src/bootstrap.ts) creates an absent schema, applies a few compatibility changes and seeds when both catalogue tables are empty. It is not a general migration system. Preserve the deployment secrets and database volume.

## Access and catalog limits

The MCP tools `track_order` and `cancel_order` use the authenticated owner's order service. Checking an order advances its simulated status according to elapsed time. Cancellation checks the current state before applying the transition.

`POST /api/eval/token` issues a one-hour bearer token for a fresh passwordless test user. The per-process rate limit resets on restart and does not coordinate across instances. Browser approval requires a registered account.

Existing databases need [migration 002](migrations/002-vegan.sql) to save the vegan diet. The catalog lacks verified vegan ingredient data, so the server blocks ordering under that constraint.
