import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { seed } from "./seed.ts";
import { z } from "zod";
const db = new Pool({
  connectionString: z.string().min(1).parse(process.env.DATABASE_URL),
});
const client = await db.connect();
try {
  await client.query("SELECT pg_advisory_lock(73629201)");
  const { rows } = await client.query(
    "SELECT to_regclass('public.restaurants') AS catalogue",
  );
  if (!rows[0].catalogue) {
    const schema = await readFile(
      new URL("../schema.sql", import.meta.url),
      "utf8",
    );
    await client.query("BEGIN;" + schema + "COMMIT;");
  } else {
    await client.query(
      await readFile(
        new URL("../migrations/001-chat-and-cart.sql", import.meta.url),
        "utf8",
      ),
    );
  }
  await client.query(
    await readFile(
      new URL("../migrations/002-vegan.sql", import.meta.url),
      "utf8",
    ),
  );
  await client.query(
    "ALTER TABLE checkout_quotes ADD COLUMN IF NOT EXISTS snapshot_hash text CHECK(snapshot_hash ~ '^[0-9a-f]{64}$')",
  );
  await client.query(
    "ALTER TYPE allergen ADD VALUE IF NOT EXISTS 'sesame'; ALTER TABLE dishes ADD COLUMN IF NOT EXISTS sesame_verified boolean NOT NULL DEFAULT false; ALTER TABLE modifiers ADD COLUMN IF NOT EXISTS sesame_verified boolean NOT NULL DEFAULT false",
  );
  const {
    rows: [counts],
  } = await client.query(
    "SELECT (SELECT count(*) FROM restaurants)::int AS restaurants,(SELECT count(*) FROM dishes)::int AS dishes",
  );
  if (counts.restaurants === 0 && counts.dishes === 0) {
    console.log(
      "Seeded",
      await seed((sql, params) => client.query(sql, params)),
    );
  } else console.log("Preserving existing catalogue", counts);
} finally {
  client.release(true);
  await db.end();
}
