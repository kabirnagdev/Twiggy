import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { search, menu } from "./catalog.ts";
import { checkout } from "./checkout.ts";
import { untrusted } from "./guardrails.ts";
export { filterMenu, openAt, eta } from "./catalog.ts";

const digest = (token: string) => createHash("sha256").update(token).digest();

export async function identify(db: Pool, header?: string) {
  return (await authenticatedToken(db, header))?.user_id;
}

export async function authenticatedToken(db: Pool, header?: string) {
  const token = /^Bearer (tg_[A-Za-z0-9_-]{43})$/i.exec(header ?? "")?.[1];
  if (!token) return;
  const result = await db.query<{ id: string; user_id: string }>(
    "SELECT id,user_id FROM api_tokens WHERE digest=$1 AND revoked_at IS NULL AND expires_at>now()",
    [digest(token)],
  );
  return result.rows[0];
}

// Only invoked after successful Better Auth login.
export async function issue(db: Pool, owner: string) {
  const token = "tg_" + randomBytes(32).toString("base64url");
  const result = await db.query(
    "INSERT INTO api_tokens(user_id,digest) VALUES($1,$2) RETURNING id,expires_at",
    [owner, digest(token)],
  );
  return { ...result.rows[0], token };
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
  return {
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
    orders: () => rows("SELECT id,placed_at FROM orders WHERE user_id=$1"),
    order: async (id: string) => {
      const order = await one(
        `SELECT o.id,o.placed_at,q.total,q.address_snapshot,
      ARRAY(SELECT to_jsonb(i)-'user_id' FROM order_items i WHERE i.user_id=$1 AND i.order_id=o.id) items,
      to_jsonb(ARRAY(SELECT h.status FROM order_history h WHERE h.user_id=$1 AND h.order_id=o.id ORDER BY seq)) history
      FROM orders o JOIN checkout_quotes q ON q.user_id=o.user_id AND q.id=o.quote_id
      WHERE o.user_id=$1 AND o.id=$2`,
        id,
      );
      // Older snapshots may predate the untrusted field names.
      for (const line of order?.items ?? []) {
        line.modifier_snapshot = line.modifier_snapshot.map(
          (m: Record<string, unknown>) => ({
            modifier_id: m.id,
            extra_paise: Number(m.extra_price),
            untrusted_name: untrusted(String(m.untrusted_name ?? m.name ?? "")),
          }),
        );
      }
      return order;
    },
    menu: (id: string) => menu(db, owner, id, clock()),
    search: (address: string, input: unknown) =>
      search(db, owner, address, input, clock()),
    ...checkout(db, owner, clock),
  };
}
