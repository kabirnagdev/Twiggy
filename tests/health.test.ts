import { test, expect, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { build, runtimeApp } from "../src/factory.ts";

const fixture = {
  DATABASE_URL: "postgresql://127.0.0.1:1/unused",
  BASE_URL: "https://twiggy.invalid",
  BETTER_AUTH_SECRET: "local-test-only-never-use-in-production-1234",
};

test.each([
  ["DATABASE_URL", undefined],
  ["BETTER_AUTH_SECRET", "short"],
  ["BASE_URL", "invalid"],
  ["BASE_URL", "http://twiggy.invalid"],
] as const)("hosted startup fails closed for %s", async (key, value) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = runtimeApp({ ...fixture, [key]: value }, true);
    try {
      for (const url of ["/", "/health", "/mcp"]) {
        const res = await app.inject({
          url,
          method: url === "/mcp" ? "POST" : "GET",
        });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({
          status: "unavailable",
          error: "Service configuration incomplete",
        });
      }
      expect(log.mock.calls).toEqual([
        ["Twiggy invalid runtime settings: " + key],
      ]);
    } finally {
      await app.close();
    }
  } finally {
    log.mockRestore();
  }
});

test("hosted UI starts independently of database readiness and VERCEL flag", async () => {
  const app = runtimeApp(fixture, true);
  try {
    expect((await app.inject("/")).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/mcp" })).statusCode).toBe(
      401,
    );
  } finally {
    await app.close();
  }
});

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
