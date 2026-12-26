import { test, expect, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { readFile } from "node:fs/promises";
import Fastify from "fastify";
import { genie } from "../src/genie.ts";
import { ordering } from "../src/ordering.ts";
import { conversations } from "../src/conversation.ts";

// No registration, secrets or access tokens. Only a mock identity can pass.
vi.mock("../src/domain.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/domain.ts")>();
  const identity = (header: string) =>
    header === "Bearer mock"
      ? { user_id: "test", id: "00000000-0000-4000-8000-000000000001" }
      : header === "Bearer second"
        ? { user_id: "test", id: "00000000-0000-4000-8000-000000000002" }
        : undefined;
  return {
    ...real,
    authenticatedToken: async (_: unknown, h: string) => identity(h),
    identify: async (_: unknown, h: string) => identity(h)?.user_id,
  };
});

test("isolated Fastify instances share fenced chat state, validate stale carts and refuse malformed quantities", async () => {
  const db = new PGlite();
  const query = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const pool = {
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool;
  const begin = conversations(pool);
  const headers = { authorization: "Bearer mock" };
  const instance = () => {
    const app = Fastify();
    ordering(
      app,
      pool,
      "https://twiggy.invalid",
      "",
      async () => {
        throw Error("No sign-in in mock");
      },
      () => new Date("2026-01-05T12:00Z"),
    );
    genie(app, begin);
    return app;
  };
  const a = instance(),
    b = instance();
  const chat = async (app: typeof a, message: string) => {
    const r = await app.inject({
      method: "POST",
      url: "/api/chat",
      headers,
      payload: { message },
    });
    expect(r.statusCode, r.body).toBe(200);
    return r.body
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
  };
  const add = async (quantity: number, version?: number) => {
    const r = await b.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        ...headers,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "add_to_cart",
          arguments: { dish_id: "D0001", quantity, version },
        },
      },
    });
    const response = JSON.parse(r.body.match(/^data:\s*(.+)$/m)?.[1] ?? r.body);
    expect(response.result.isError, r.body).toBe(true);
    return JSON.parse(response.result.content[0].text);
  };
  try {
    await db.exec(await readFile("schema.sql", "utf8"));
    const migration = await readFile(
      "migrations/001-chat-and-cart.sql",
      "utf8",
    );
    await db.exec(migration);
    await db.exec(migration);
    await db.exec(`INSERT INTO "user" VALUES('test','Test','test@example.invalid',false,null,now(),now());
    INSERT INTO api_tokens(id,user_id,digest) VALUES('00000000-0000-4000-8000-000000000001','test',decode(repeat('00',32),'hex'));
    INSERT INTO api_tokens(id,user_id,digest) VALUES('00000000-0000-4000-8000-000000000002','test',decode(repeat('01',32),'hex'));
    INSERT INTO profiles VALUES('test','Pune','veg','{}',50000);
    INSERT INTO addresses(user_id,address,lat,lng) VALUES('test','home',0,0);
    INSERT INTO restaurants VALUES('R001','Cafe','Pune','Indian','',0,0,4,2,true,'UTC',0);
    INSERT INTO opening_hours VALUES('R001',1,'00:00','24:00');
    INSERT INTO dishes VALUES('D0001','R001','Tea',4000,4,10,1,'veg','yes','known','{}');`);
    for (const quantity of [0, -1, 2147483648]) {
      expect(await add(quantity)).toMatchObject({
        code: "INVALID_INPUT",
        next: expect.stringMatching(/positive/),
      });
    }
    expect((await query("SELECT * FROM cart_items")).rows).toHaveLength(0);
    const menu = await chat(a, "show menu");
    expect(
      menu.map((e) => e.tool).filter(Boolean),
      JSON.stringify(menu),
    ).toEqual(["view_cart", "search_restaurants"]);
    const selected = await chat(b, "first");
    expect(
      selected.some((e) => e.approval_url),
      JSON.stringify(selected),
    ).toBe(true);
    const previous = selected.filter((e) => e.cart).at(-1).cart;
    const refused = await chat(a, "yes");
    expect(
      refused.some((e) => e.error?.includes("Confirmation required")),
      JSON.stringify(refused),
    ).toBe(true);
    expect((await query("SELECT * FROM orders")).rows).toHaveLength(0);
    await db.exec("DELETE FROM carts WHERE user_id='test'");
    const fresh = (await chat(b, "add D0001"))
      .filter((e) => e.cart)
      .at(-1).cart;
    expect(fresh.version).not.toBe(previous.version);
    expect(await add(1, previous.version)).toMatchObject({
      code: "CART_CHANGED",
    });
    expect((await query("SELECT quantity FROM cart_items")).rows).toEqual([
      { quantity: 1 },
    ]);
    expect(await begin("Bearer invalid")).toBe("unauthorized");
    const lease = await begin(headers.authorization);
    if (typeof lease === "string") throw Error(lease);
    expect(lease.state.pending).toBeDefined();
    expect(await begin("Bearer second")).toMatchObject({ state: {} });
    expect(await begin(headers.authorization)).toBe("busy");
    await db.exec("UPDATE api_tokens SET turn_until=now()-interval '1 minute'");
    const takeover = await begin(headers.authorization);
    if (typeof takeover === "string") throw Error(takeover);
    expect(takeover.state).toEqual({});
    await expect(lease.finish(lease.state)).rejects.toThrow("Turn expired");
    await takeover.finish({ options: [1] });
    await db.exec("UPDATE api_tokens SET chat_until=now()-interval '1 minute'");
    expect(await begin(headers.authorization)).toMatchObject({ state: {} });
  } finally {
    await a.close();
    await b.close();
    await db.close();
  }
}, 40000);

test("existing installations keep cart data on the revision and chat migration", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE api_tokens (id int);
      INSERT INTO api_tokens VALUES(1);
      CREATE TABLE carts (user_id text PRIMARY KEY,version bigint DEFAULT 1);
      INSERT INTO carts VALUES('existing',2);`);
    const sql = await readFile("migrations/001-chat-and-cart.sql", "utf8");
    await db.exec(sql);
    await db.exec(sql);
    expect(
      (await db.query("SELECT chat_state,turn_until FROM api_tokens")).rows,
    ).toEqual([{ chat_state: {}, turn_until: null }]);
    expect(
      (await db.query("SELECT version::int AS version FROM carts")).rows,
    ).toEqual([{ version: 2 }]);
    const fresh = await db.query(
      "INSERT INTO carts(user_id) VALUES('new') RETURNING version>2 AS advanced",
    );
    expect(fresh.rows).toEqual([{ advanced: true }]);
  } finally {
    await db.close();
  }
}, 30000);

test("MCP initialization failure returns a retryable chat error before any tools", async () => {
  const app = Fastify();
  const finish = vi.fn(async () => {});
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    genie(
      app,
      async () => ({ state: {}, finish }),
      true,
      async () => {
        throw Error("private diagnostic marker");
      },
    );
    const result = await app.inject({
      method: "POST",
      url: "/api/chat",
      headers: { authorization: "Bearer mock" },
      payload: { message: "something spicy under ₹300" },
    });
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).error).toMatch(/connect.*Retry/);
    expect(result.body).not.toMatch(/order history|private diagnostic|tool/);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private diagnostic");
    expect(finish).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
    await app.close();
  }
});

test("MCP requests share the account limit across tokens and reset next minute", async () => {
  const app = Fastify();
  const time = vi.spyOn(Date, "now").mockReturnValue(60000);
  try {
    const dispatch = ordering(
      app,
      {} as Pool,
      "https://twiggy.invalid",
      "",
      async () => "test",
    );
    const send = (token: string) =>
      dispatch(
        "Bearer " + token,
        new Headers({
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      );
    for (let i = 0; i < 120; i++) expect((await send("mock")).status).toBe(200);
    expect((await send("second")).status).toBe(429);
    time.mockReturnValue(120000);
    expect((await send("second")).status).toBe(200);
  } finally {
    time.mockRestore();
    await app.close();
  }
});
