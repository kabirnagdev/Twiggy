import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { search, menu } from "./catalog.ts";
import { checkout, atomic } from "./checkout.ts";
import { untrusted } from "./guardrails.ts";
import { account, evalProfile } from "./account.ts";
export { filterMenu, openAt, eta } from "./catalog.ts";

const digest = (token: string) => createHash("sha256").update(token).digest();

export async function identify(
  db: Pool,
  header?: string,
  allowEvaluation = false,
  mcp = false,
) {
  return (await authenticatedToken(db, header, allowEvaluation, mcp))?.user_id;
}

export async function authenticatedToken(
  db: Pool,
  header?: string,
  allowEvaluation = false,
  mcp = false,
) {
  const token = /^Bearer (t[wmg]_[A-Za-z0-9_-]{43})$/i.exec(header ?? "")?.[1];
  // The prefix is covered by the digest. Legacy tokens lack a purpose, so
  // only fresh web sessions can access account routes.
  if (!token || (!mcp && !token.startsWith("tw_"))) return;
  const result = await db.query<{ id: string; user_id: string }>(
    `SELECT id,user_id FROM api_tokens WHERE digest=$1 AND revoked_at IS NULL AND expires_at>now() AND ($2::boolean OR NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id=api_tokens.user_id AND u.email=api_tokens.user_id || '@eval.invalid'))`,
    [digest(token), allowEvaluation],
  );
  return result.rows[0];
}

// Only for a verified login or a brand-new simulated evaluation identity.
export async function issue(
  db: Pool | PoolClient,
  owner: string,
  evaluation = false,
  personal = false,
) {
  const token =
    (personal ? "tm_" : "tw_") + randomBytes(32).toString("base64url");
  const result = await db.query(
    "INSERT INTO api_tokens(user_id,digest,expires_at) VALUES($1,$2,now()+$3::interval) RETURNING id,expires_at",
    [
      owner,
      digest(token),
      evaluation ? "1 hour" : personal ? "7 days" : "24 hours",
    ],
  );
  return { ...result.rows[0], token };
}

// Serialize issuance across instances. Revocation cannot reset the hourly quota.
export async function issueForAccount(
  db: Pool,
  owner: string,
  personal = false,
) {
  return atomic(db, async (tx) => {
    await tx.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner]);
    const {
      rows: [usage],
    } = await tx.query(
      "SELECT count(*)::int AS n FROM api_tokens WHERE user_id=$1 AND issued_at>now()-interval '1 hour'",
      [owner],
    );
    if (usage.n >= 10) return null;
    return issue(tx, owner, false, personal);
  });
}

export async function createEvaluation(db: Pool, input: unknown) {
  const p = evalProfile.parse(input);
  const id = randomUUID();
  return atomic(db, async (tx) => {
    await tx.query(
      'INSERT INTO "user"(id,name,email,"createdAt","updatedAt") VALUES ($1,$2,$3,now(),now())',
      [id, "Evaluation", id + "@eval.invalid"],
    );
    await account(db, id, () => new Date()).save(
      {
        city: p.city,
        address: "Simulation, " + p.city,
        diet: p.diet === "eggetarian" ? "egg" : p.diet,
        exclude: p.allergens,
        budget_paise: Math.round(p.budget * 100),
        revision: null,
      },
      tx,
    );
    const { token } = await issue(tx, id, true);
    return { token };
  });
}

export function services(
  db: Pool,
  owner: string,
  clock: () => Date = () => new Date(),
) {
  const rows = async (sql: string, ...args: unknown[]) =>
    (await db.query(sql, [owner, ...args])).rows;
  const one = async (sql: string, ...args: unknown[]) =>
    (await rows(sql, ...args))[0];
  const profile = account(db, owner, clock);
  const commerce = checkout(db, owner, clock);
  const api = {
    ...profile,
    tokens: () =>
      rows(
        "SELECT id,issued_at,expires_at,revoked_at FROM api_tokens WHERE user_id=$1",
      ),
    revoke: (id: string) =>
      one(
        "UPDATE api_tokens SET revoked_at=now() WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id",
        id,
      ),
    cart: () =>
      one(`SELECT c.id,c.version,COALESCE(json_agg(f - 'user_id') FILTER (WHERE i.id IS NOT NULL),'[]') items
      FROM carts c LEFT JOIN cart_food i ON i.user_id=c.user_id
      CROSS JOIN LATERAL (SELECT to_jsonb(i) AS f) j WHERE c.user_id=$1 GROUP BY c.user_id`),
    clear: () => one("DELETE FROM carts WHERE user_id=$1 RETURNING id"),
    orders: () =>
      rows(`SELECT o.id,o.placed_at,q.total,
      (SELECT h.status FROM order_history h WHERE h.user_id=o.user_id AND h.order_id=o.id ORDER BY seq DESC LIMIT 1) status
      FROM orders o JOIN checkout_quotes q ON q.user_id=o.user_id AND q.id=o.quote_id WHERE o.user_id=$1`),
    order: async (id: string) => {
      const order = await one(
        `SELECT o.id,o.placed_at,q.total,q.address_snapshot,q.line_snapshot,
      ARRAY(SELECT to_jsonb(i)-'user_id' FROM order_items i WHERE i.user_id=$1 AND i.order_id=o.id) items,
      to_jsonb(ARRAY(SELECT h.status FROM order_history h WHERE h.user_id=$1 AND h.order_id=o.id ORDER BY seq)) history
      FROM orders o JOIN checkout_quotes q ON q.user_id=o.user_id AND q.id=o.quote_id
      WHERE o.user_id=$1 AND o.id=$2`,
        id,
      );
      // Older snapshots may predate the untrusted field names.
      for (const line of order?.items ?? []) {
        const snapshot =
          Array.isArray(order.line_snapshot) &&
          order.line_snapshot.find(
            (s: { dish: string }) => s.dish === line.dish_id,
          );
        line.untrusted_name = untrusted(
          String(snapshot?.untrusted_name ?? line.dish_id),
        );
        line.modifier_snapshot = line.modifier_snapshot.map(
          (m: Record<string, unknown>) => ({
            modifier_id: m.id,
            extra_paise: Number(m.extra_price),
            untrusted_name: untrusted(String(m.untrusted_name ?? m.name ?? "")),
          }),
        );
      }
      if (order) delete order.line_snapshot;
      return order;
    },
    menu: (id: string) => menu(db, owner, id, clock()),
    search: (address: string, input: unknown) =>
      search(db, owner, address, input, clock()),
    ...commerce,
  };
  return {
    ...api,
    async orderProgress(id: string, cancel = false) {
      await profile.syncOrders(id);
      if (cancel && !(await commerce.cancel(id))) return undefined;
      return api.order(id);
    },
  };
}
