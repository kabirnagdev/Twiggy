import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { atomic } from "./checkout.ts";
import { Refusal } from "./guardrails.ts";

const profile = z.strictObject({
  city: z.string().trim().min(1).max(100),
  address: z.string().trim().min(3).max(300),
  diet: z.enum(["veg", "jain", "egg", "nonveg", "vegan"]),
  exclude: z
    .array(
      z.enum([
        "egg",
        "dairy",
        "soy",
        "gluten",
        "tree_nut",
        "peanut",
        "shellfish",
        "sesame",
      ]),
    )
    .max(8),
  budget_paise: z.int().nonnegative().nullable(),
  revision: z.string().nullable(),
});

export const evalProfile = z.strictObject({
  city: profile.shape.city,
  allergens: profile.shape.exclude,
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  budget: z
    .number()
    .nonnegative()
    .max(10000000)
    .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6),
});
export function account(db: Pool, user: string, clock: () => Date) {
  return {
    settings: async () => {
      const {
        rows: [p],
      } = await db.query(
        `SELECT p.city,p.diet_tag diet,to_jsonb(p.allergies) AS exclude,p.budget::float budget_paise,
    a.address,a.id address_id,p.xmin::text revision
    FROM profiles p LEFT JOIN addresses a ON a.user_id=p.user_id WHERE p.user_id=$1 ORDER BY a.id LIMIT 1`,
        [user],
      );
      const options = await db.query(
        "SELECT DISTINCT city,cuisine FROM restaurants ORDER BY city,cuisine",
      );
      return { profile: p ?? null, options: options.rows };
    },
    save: async (input: unknown, transaction?: PoolClient) => {
      const p = profile.parse(input);
      const persist = async (tx: PoolClient) => {
        await tx.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [user]);
        const current = (
          await tx.query(
            "SELECT city,xmin::text revision FROM profiles WHERE user_id=$1 FOR UPDATE",
            [user],
          )
        ).rows[0];
        if ((current?.revision ?? null) !== p.revision)
          throw new Refusal(
            "PROFILE_CHANGED",
            "Settings changed.",
            "Reopen settings before saving.",
          );
        // Use the local catalog's center for approximate ETAs without sending addresses to a geocoder.
        const center = (
          await tx.query(
            "SELECT avg(lat) lat,avg(lng) lng FROM restaurants WHERE city=$1 GROUP BY city",
            [p.city],
          )
        ).rows[0];
        if (!center)
          throw new Refusal(
            "INVALID_INPUT",
            "Unknown city.",
            "Choose a listed city.",
          );
        await tx.query(
          `INSERT INTO profiles(user_id,city,diet_tag,allergies,budget) VALUES($1,$2,$3,ARRAY(SELECT jsonb_array_elements_text($4::jsonb)::allergen),$5)
    ON CONFLICT(user_id) DO UPDATE SET city=excluded.city,diet_tag=excluded.diet_tag,allergies=excluded.allergies,budget=excluded.budget`,
          [user, p.city, p.diet, JSON.stringify(p.exclude), p.budget_paise],
        );
        const args = [user, p.address, center.lat, center.lng];
        const updated = await tx.query(
          `UPDATE addresses SET address=$2,
            lat=CASE WHEN $5 AND address=$2 THEN lat ELSE $3 END,
            lng=CASE WHEN $5 AND address=$2 THEN lng ELSE $4 END
          WHERE user_id=$1 AND id=(SELECT id FROM addresses WHERE user_id=$1 ORDER BY id LIMIT 1) RETURNING id`,
          [...args, current?.city === p.city],
        );
        if (!updated.rows.length)
          await tx.query(
            "INSERT INTO addresses(user_id,address,lat,lng) VALUES($1,$2,$3,$4)",
            args,
          );
        return { saved: true };
      };
      return transaction ? persist(transaction) : atomic(db, persist);
    },
    // Advance simulated orders on demand, using server time and the DB transition trigger.
    syncOrders: (id?: string) =>
      atomic(db, async (tx) => {
        const now = clock().getTime();
        const orders = await tx.query(
          "SELECT id,placed_at FROM orders WHERE user_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY id FOR UPDATE",
          [user, id ?? null],
        );
        const stages = [
          "placed",
          "accepted",
          "preparing",
          "dispatched",
          "delivered",
        ];
        for (const order of orders.rows) {
          const args = [user, order.id];
          const last = (
            await tx.query(
              "SELECT status FROM order_history WHERE user_id=$1 AND order_id=$2 ORDER BY seq DESC LIMIT 1",
              args,
            )
          ).rows[0];
          const index = stages.indexOf(last?.status);
          if (index < 0) continue;
          const start = new Date(order.placed_at).getTime();
          for (
            let n = index + 1;
            n < stages.length && start + 60000 * n <= now;
            n++
          ) {
            await tx.query(
              "INSERT INTO order_history(user_id,order_id,status,changed_at) VALUES($1,$2,$3,$4)",
              [...args, stages[n], new Date(start + 60000 * n)],
            );
          }
        }
        return { synced: true };
      }),
  };
}
