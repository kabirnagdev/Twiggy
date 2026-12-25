import { test, expect } from "vitest";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { build } from "../src/app.ts";

test("readiness requires seeded data and a working database", async () => {
  let seeded = false;
  let online = true;
  const pool = {
    connect() {},
    async query() {
      if (!online) throw new Error("private database error");
      return { rows: [{ restaurants: 120, dishes: seeded ? 3000 : 0 }] };
    },
  } as unknown as Pool;
  const app = build(
    pool,
    randomBytes(32).toString("hex"),
    "http://localhost:3000",
  );
  try {
    const health = () => app.inject({ method: "GET", url: "/health" });
    expect((await health()).statusCode).toBe(503);
    seeded = true;
    const ready = await health();
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({
      status: "ok",
      restaurants: 120,
      dishes: 3000,
    });
    online = false;
    const offline = await health();
    expect(offline.statusCode).toBe(503);
    expect(offline.json()).toEqual({ status: "unavailable" });
  } finally {
    await app.close();
  }
});
