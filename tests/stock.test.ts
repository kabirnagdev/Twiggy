import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { test, expect, beforeAll, afterAll } from "vitest";
import { services } from "../src/domain.ts";
const db = new PGlite();
const query = (sql: string, params: unknown[] = []) => db.query(sql, params);
const pool = {
  query,
  connect: async () => ({ query, release() {} }),
} as unknown as Pool;
const id = "00000000-0000-4000-8000-000000000001";
let time = Date.parse("2026-01-05T12:00Z");
const s = services(pool, "a", () => new Date(time));
beforeAll(async () => {
  await db.exec(await readFile("schema.sql", "utf8"));
  await db.exec(`INSERT INTO "user" VALUES('a','a','a@test.org',false,NULL,now(),now());
 INSERT INTO restaurants VALUES('R','Cafe','Pune','Indian','',0,0,4,2,true,'UTC');
 INSERT INTO opening_hours VALUES('R',1,'00:00','24:00');
 INSERT INTO dishes VALUES('D','R','Rice',100,4,10,2,'veg','yes','known','{}');
 INSERT INTO modifiers VALUES('D','${id}','Sauce',10,'veg','yes','known','{}');
 INSERT INTO addresses VALUES('a','${id}','home',0,0);
 INSERT INTO profiles VALUES('a','Pune','veg','{}',NULL);
 INSERT INTO carts(user_id,restaurant_id) VALUES('a','R');
 INSERT INTO cart_items VALUES('a','R','${id}','D',1);
 INSERT INTO cart_modifiers VALUES('a','${id}','D','${id}');`);
}, 30000);
afterAll(async () => {
  await db.close();
});
test.each(["dishes", "modifiers"])(
  "withdrawn %s blocks a confirmed order",
  async (table) => {
    const q = await s.quote(id);
    await s.confirm(q.id);
    await db.exec("UPDATE " + table + " SET available=false");
    try {
      await expect(s.place(q.id)).rejects.toThrow(/unavailable/i);
      if (table === "dishes") expect(await s.search(id, {})).toEqual([]);
      expect(await s.orders()).toHaveLength(0);
    } finally {
      await db.exec("UPDATE " + table + " SET available=true");
    }
  },
);
test("quote expires exactly ten minutes after issue", async () => {
  const q = await s.quote(id);
  await s.confirm(q.id);
  time += 600000;
  await expect(s.place(q.id)).rejects.toThrow(/confirm|expired/i);
  expect(await s.orders()).toHaveLength(0);
});
