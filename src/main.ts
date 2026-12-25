import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { z } from "zod";
if (process.argv.includes("--migrate")) {
  const db = new Pool({
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
    connectionString: z.string().min(1).parse(process.env.DATABASE_URL),
  });
  const sql = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  await db.query("BEGIN;" + sql + "COMMIT;").finally(() => db.end());
} else {
  const { runtimeApp } = await import("./factory.ts");
  const app = runtimeApp(process.env, false);
  await app.listen({ host: process.env.HOST ?? "127.0.0.1", port: 3000 });
}
