import { test, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { build } from "../src/factory.ts";
import Fastify from "fastify";

test("two independent logins and every commerce route", async () => {
  const db = new PGlite();
  await db.exec(await readFile("schema.sql", "utf8"));
  // Kysely (Better Auth) and application queries share the same isolated engine.
  const query = async (sql: string, args: unknown[] = []) => {
    const r = await db.query(sql, args);
    return {
      ...r,
      command: sql.split(" ")[0].toUpperCase(),
      rowCount: r.affectedRows,
    };
  };
  const pool = {
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool;
  const app = Fastify();
  const registered = new Set<string>();
  app.addHook("onRoute", (r) => {
    registered.add(r.method + " " + r.url);
  });
  build(pool, randomBytes(32).toString("hex"), "http://localhost:3000", app);
  let spoof = "spoof";
  const call = async (
    method: "GET" | "POST" | "DELETE" | "PATCH" | "HEAD",
    path: string,
    token?: string,
    payload?: object,
    status = 200,
  ) => {
    const r = await app.inject({
      method,
      url: "/api" + path,
      headers: token
        ? { authorization: "Bearer " + token, "x-user-id": spoof }
        : {},
      payload,
    });
    expect(
      r.statusCode,
      method + " " + path + " " + (r.statusCode === status ? "" : r.body),
    ).toBe(status);
    return method === "HEAD" ? null : r.json();
  };
  try {
    const account = async (name: string) => {
      const credentials = {
        email: name + "@example.com",
        password: randomBytes(20).toString("hex"),
      };
      await call("POST", "/register", undefined, { name, ...credentials }, 201);
      await call(
        "POST",
        "/login",
        undefined,
        { ...credentials, password: "invalid-pass-1234" },
        401,
      );
      const { id, token } = await call(
        "POST",
        "/login",
        undefined,
        credentials,
      );
      const stored = (await query("SELECT * FROM api_tokens WHERE id=$1", [id]))
        .rows[0] as any;
      expect(Buffer.from(stored.digest)).toEqual(
        createHash("sha256").update(token).digest(),
      );
      return {
        user: stored.user_id,
        id,
        token,
        item: randomUUID(),
        order: randomUUID(),
        cart: randomUUID(),
        credentials,
      };
    };
    const a = await account("alice"),
      b = await account("bob");
    await db.exec(`INSERT INTO restaurants VALUES('R001','Test','Pune','Food','untrusted',1,1,4,2,true,'Asia/Kolkata');
 INSERT INTO dishes VALUES('D0001','R001','Test',100,4,10,2,'veg','yes','known','{}');`);
    for (const u of [a, b]) {
      await query("INSERT INTO profiles VALUES($1,'Pune','veg','{}',NULL)", [
        u.user,
      ]);
      await query("INSERT INTO carts VALUES($1,$2,'R001',1)", [u.user, u.cart]);
      await query("INSERT INTO cart_items VALUES($1,'R001',$2,'D0001',1)", [
        u.user,
        u.item,
      ]);
      await query("INSERT INTO addresses VALUES($1,$2,'home',1,1)", [
        u.user,
        u.cart,
      ]);
      await query(
        `INSERT INTO checkout_quotes SELECT user_id,id,id,version,'R001',id,'home',100,now()+interval '1 hour' FROM carts WHERE user_id=$1`,
        [u.user],
      );
      const place = () =>
        query("INSERT INTO orders VALUES($1,$2,$3)", [u.user, u.order, u.cart]);
      await expect(place()).rejects.toThrow("Invalid confirmation");
      await query(
        "UPDATE checkout_quotes SET confirmed_at=now() WHERE user_id=$1",
        [u.user],
      );
      await place();
      await query(
        "INSERT INTO order_history(user_id,order_id,status) VALUES($1,$2,'placed')",
        [u.user, u.order],
      );
    }
    const snapshot = async () =>
      Promise.all(
        [
          "carts",
          "cart_items",
          "orders",
          "checkout_quotes",
          "order_history",
          "api_tokens",
        ].map(
          async (t) =>
            (await query("SELECT * FROM " + t + " WHERE user_id=$1", [b.user]))
              .rows,
        ),
      );
    const before = await snapshot();
    await db.exec(
      "INSERT INTO opening_hours SELECT 'R001',n,'00:00','24:00' FROM generate_series(1,7) n",
    );
    spoof = b.user;
    await call(
      "POST",
      "/login",
      a.token,
      { ...a.credentials, user_id: b.user },
      400,
    );
    await call(
      "POST",
      "/register",
      a.token,
      { ...a.credentials, name: "alice", user_id: b.user },
      400,
    );
    await call(
      "POST",
      "/login",
      a.token,
      { ...a.credentials, email: b.credentials.email },
      401,
    );
    await call("GET", "/tokens", "tg_" + "0".repeat(43), undefined, 401);
    const cases = [
      ["GET", "/account"],
      ["GET", "/basket"],
      ["POST", "/search"],
      ["POST", "/menu"],
      ["POST", "/profile"],
      ["POST", "/tokens"],
      ["POST", "/orders/sync"],
      ["GET", "/cart"],
      ["POST", "/cart/items"],
      ["DELETE", "/cart"],
      ["PATCH", "/cart/items/:id", b.item],
      ["DELETE", "/cart/items/:id", b.item],
      ["GET", "/orders"],
      ["GET", "/orders/:id", b.order],
      ["POST", "/orders/:id/cancel", b.order],
      ["GET", "/tokens"],
      ["DELETE", "/tokens/:id", b.id],
    ] as const;
    const covered = new Set<string>();
    await call("POST", "/tokens", a.token, b.credentials, 403);
    await call(
      "POST",
      "/profile",
      a.token,
      { ...b.credentials, profile: {} },
      403,
    );
    for (const [method, url, key] of cases) {
      const path = url.replace(":id", key ?? "");
      const body = method === "PATCH" ? { quantity: 5 } : undefined;
      covered.add(method + " /api" + url);
      await call(method, path, undefined, body, 401);
      await call(method, path + "?user_id=" + b.user, a.token, body, 400);
      if (key) await call(method, path, a.token, body, 404);
      if (method === "GET") {
        covered.add("HEAD /api" + url);
        await call("HEAD", path, a.token, undefined, key ? 404 : 200);
      }
    }
    expect(registered).toEqual(
      new Set([
        ...covered,
        "POST /api/login",
        "POST /api/eval/token",
        "POST /api/register",
        "GET /health",
        "HEAD /health",
        "POST /mcp",
        "GET /",
        "HEAD /",
        "GET /cuisines.jpg",
        "HEAD /cuisines.jpg",
        "POST /api/chat",
        "GET /approve/:id",
        "HEAD /approve/:id",
        "POST /approve/:id",
      ]),
    );
    expect(
      (await call("GET", "/cart", a.token)).items.map((x: any) => x.id),
    ).toEqual([a.item]);
    expect(
      (await call("GET", "/orders", a.token)).map((x: any) => x.id),
    ).toEqual([a.order]);
    const tokens = await call("GET", "/tokens", a.token);
    expect(tokens.map((x: any) => x.id)).toEqual([a.id]);
    expect(Object.keys(tokens[0]).sort()).toEqual([
      "expires_at",
      "id",
      "issued_at",
      "revoked_at",
    ]);
    await call(
      "PATCH",
      "/cart/items/" + a.item,
      a.token,
      { quantity: 2, user_id: b.user },
      400,
    );
    await call("PATCH", "/cart/items/" + a.item, a.token, { quantity: 2 });
    await call(
      "POST",
      "/cart/items",
      a.token,
      { dish_id: "D0001", user_id: b.user },
      400,
    );
    expect((await call("GET", "/cart", a.token)).items[0].quantity).toBe(2);
    await call("DELETE", "/cart/items/" + a.item, a.token);
    await call("DELETE", "/cart", a.token);
    await call("POST", "/cart/items", a.token, {
      dish_id: "D0001",
      quantity: 2,
    });
    expect((await call("GET", "/cart", a.token)).items[0].quantity).toBe(2);
    await call("POST", "/orders/" + a.order + "/cancel", a.token);
    expect((await call("GET", "/orders/" + a.order, a.token)).history).toEqual([
      "placed",
      "cancelled",
    ]);
    await call("DELETE", "/tokens/" + a.id, a.token);
    await call("GET", "/tokens", a.token, undefined, 401);
    expect(await snapshot()).toEqual(before);
    expect((await call("GET", "/cart", b.token)).items[0].id).toBe(b.item);
    expect((await call("GET", "/orders/" + b.order, b.token)).history).toEqual([
      "placed",
    ]);
    await expect(
      query("UPDATE restaurants SET timezone='Fake/Zone'"),
    ).rejects.toThrow();
    await expect(query("UPDATE dishes SET allergens=NULL")).rejects.toThrow();
    await expect(query("UPDATE cart_items SET quantity=0")).rejects.toThrow();
    await expect(query("UPDATE checkout_quotes SET total=0")).rejects.toThrow(
      "Issue a new quote",
    );
    await expect(
      query(
        "INSERT INTO order_history(user_id,order_id,status) VALUES($1,$2,'cancelled')",
        [a.user, b.order],
      ),
    ).rejects.toThrow();
    const quote = async () =>
      (
        await query(
          `INSERT INTO checkout_quotes
 SELECT user_id,gen_random_uuid(),id,version,'R001',id,'home',100,now()+interval '1 hour',now()
 FROM carts WHERE user_id=$1 RETURNING id`,
          [b.user],
        )
      ).rows[0] as { id: string };
    const stale = await quote();
    await query(
      "INSERT INTO modifiers(dish_id,id,name,extra_price) VALUES('D0001',$1,'extra',0)",
      [b.item],
    );
    await query("INSERT INTO cart_modifiers VALUES($1,$2,'D0001',$2)", [
      b.user,
      b.item,
    ]);
    expect((await call("GET", "/cart", b.token)).items[0].allergens).toBeNull();
    const create = (id: string) =>
      query("INSERT INTO orders(user_id,quote_id) VALUES($1,$2)", [b.user, id]);
    await expect(create((await quote()).id)).rejects.toThrow(
      "Invalid confirmation",
    );
    await query(
      "UPDATE modifiers SET allergen_state='known',added_allergens='{peanut}'",
    );
    expect((await call("GET", "/cart", b.token)).items[0].allergens).toEqual([
      "peanut",
    ]);
    await expect(create(stale.id)).rejects.toThrow("Invalid confirmation");
    await query(
      "UPDATE api_tokens SET issued_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE user_id=$1",
      [b.user],
    );
    await call("GET", "/cart", b.token, undefined, 401);
  } finally {
    await app.close();
    await db.close();
  }
}, 60000);
