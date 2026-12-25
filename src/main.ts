import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { build } from "./app.ts";
import { z } from "zod";
const db = new Pool({
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
  connectionString: z.string().min(1).parse(process.env.DATABASE_URL),
});
if (process.argv.includes("--migrate")) {
  const sql = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  await db.query("BEGIN;" + sql + "COMMIT;").finally(() => db.end());
} else {
  const app = build(
    db,
    z.string().min(32).parse(process.env.BETTER_AUTH_SECRET),
    process.env.BASE_URL ?? "http://localhost:3000",
  );
  app.addHook("onClose", async () => db.end());
  await app.listen({ host: process.env.HOST ?? "127.0.0.1", port: 3000 });
}
