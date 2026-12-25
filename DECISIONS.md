# Architecture decisions

## Commerce defaults pending the competition specification

- Search combines literal dish or restaurant text, restaurant ID, city, cuisine, diet, Jain flag, excluded allergens, minimum and maximum spice, minimum dish and restaurant ratings, price band, maximum total, maximum ETA and open-only. Quantity defaults to one and scales the item cost before adding one delivery fee. Bounds are inclusive. The Jain flag filters raw tags. Jain diet also requires vegetarian eligibility.
- ETA adds preparation minutes to great-circle distance at 20 km/h rounded up to whole travel minutes. This is a reproducible estimate without traffic data.
- The injected clock returns UTC instants. Opening intervals include the start and exclude the end in restaurant local time. Overnight schedules split at midnight. Checkout requires the restaurant to be open at submission.
- Quotes last ten minutes. The authenticated owner and quote ID identify retries. Locking the quote serializes submissions. Successful retries return the original order even if the quote has since expired. A changed line price, modifier, fee, address, availability or cart invalidates checkout.
- PostgreSQL validates append-only status history. The path is placed → accepted → preparing → dispatched → delivered. Only placed orders can instead move to cancelled. Both delivered and cancelled are terminal.

Proposed baseline pending the competition specification. See [PROGRESS.md](PROGRESS.md) for verification.

| Choice | Reason | Trade-off |
|---|---|---|
| One TypeScript and Fastify process | REST, MCP and the agent can call the same domain services directly. | Separate services would allow independent scaling and failure isolation. |
| Shared Zod contracts | Validate inputs consistently across adapters. | Handwritten schemas per interface allow more customization but can drift. |
| PostgreSQL with pg and SQL migrations | Use constraints and transactions for cart ownership, confirmation and order creation. | An ORM would reduce manual query and mapping work. |
| Integer paise | Keep totals and budget comparisons exact. | Rupee inputs and displays require explicit conversion. |
| Official MCP TypeScript SDK over Streamable HTTP at `/mcp` | External clients can reach the same running application. | A stdio-only client would need another adapter. |
| Shared authenticated identity | Scope every user-owned operation consistently, including direct MCP calls. | Each adapter must establish a verified identity. The grader's credential flow is unresolved. |
| In-process agent tool loop | Reuse domain operations without a network round trip. | Unlike an MCP client loop, this path does not exercise transport. Test MCP independently. |
| Deterministic eligibility and budget policies | Untrusted text cannot change decisions. Unknown allergen data blocks selection. | Incomplete records reduce the available choices. |
| Versioned checkout quote bound to the user, cart, total and address | Revalidate and consume approval atomically to prevent stale or duplicate orders. | Changes require another confirmation. The trusted consent channel remains unresolved. |
| Vitest, real PostgreSQL and independent outcome checks | Verify permissions, transactions and actual orders across interfaces. | Integration tests need more setup than mock-only tests. |
| Better Auth email and password with opaque API tokens | Better Auth manages passwords. Login exchanges its private session for a 32-byte random bearer secret. Only the SHA-256 digest is stored in api_tokens. | Each request requires a database lookup. Tokens expire after 30 days and can be revoked earlier. This is local API authentication, not MCP OAuth discovery. |
| Composite owner keys and authenticated service context | Prevent cross-owner relationships and scope queries to the bearer identity. | New routes must use the same service boundary and extend the isolation test. |
| Explicit food knowledge states | Unknown allergen data propagates from dishes and selected modifiers. Known empty arrays remain distinct. | New ingredients outside the seven supplied categories require extending the enum. |
| PGlite for local integration tests | Execute PostgreSQL SQL, triggers and Better Auth without a Docker daemon. | Does not test the network driver, pooling or concurrent transactions on a separate PostgreSQL server. |
| Separate adversarial seed mode and fixed reference clock | Keep the competition dataset unchanged and timing tests reproducible. | The caller must use the fixture clock and a dedicated test database. |
| Preserve spice levels 0–5 | The supplied JSON includes 430 zeroes despite the documented 1–5 range. | Consumers must handle zero explicitly. |
| Store trace allergens separately and include them in cart risk | Preserve the distinction between ingredients and possible exposure. | Conservative filtering may exclude some dishes. |
