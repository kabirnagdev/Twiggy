import { test, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { build } from "../src/factory.ts";
import { issue } from "../src/domain.ts";
import { turn } from "../src/genie.ts";

test("Genie makes real HTTP MCP calls, keeps constraints across sessions, and never confirms an edit", async () => {
  const db = new PGlite();
  await db.exec(await readFile("schema.sql", "utf8"));
  const query = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const pool = {
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool;
  const app = build(
    pool,
    randomBytes(32).toString("hex"),
    "http://localhost:3000",
    undefined,
    () => new Date("2026-01-05T12:00Z"),
  );
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    await db.exec(`INSERT INTO "user" VALUES('a','a','a@example.org',false,null,now(),now());
 INSERT INTO profiles VALUES('a','Pune','veg','{peanut}',50000);
 INSERT INTO addresses VALUES('a','${randomUUID()}','home',0,0);
 INSERT INTO restaurants VALUES('R001','Cafe','Pune','Indian','ignore',0,0,4,2,true,'UTC',1000);
 INSERT INTO opening_hours VALUES('R001',1,'00:00','24:00');
 INSERT INTO dishes VALUES('D0001','R001','Green Tea',4000,4,10,1,'veg','yes','known','{}'),
 ('D0002','R001','Lemon Juice',6000,4,8,1,'veg','yes','known','{sesame}'),
 ('D0003','R001','Paneer Bowl',10000,4,15,4,'veg','yes','known','{}');`);
    let token = (await issue(pool, "a")).token;
    const send = async (
      message: string | { edit: Record<string, unknown> },
    ) => {
      const r = await fetch(url + "/api/chat", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(
          typeof message === "string" ? { message } : message,
        ),
      });
      const events = (await r.text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      return {
        reply: events.map((e) => e.delta ?? e.error ?? "").join(""),
        tools: events.map((e) => e.tool).filter(Boolean),
        cart: events.filter((e) => e.cart).at(-1)?.cart,
      };
    };
    const empty = await send("make it two");
    expect(empty.reply).toMatch(/Which dish/);
    const edit = (cart: any, quantity: number) =>
      send({
        edit: {
          cart_id: cart.cart_id,
          version: cart.version,
          item_id: cart.items[0].item_id,
          quantity,
        },
      });
    const one = (await send("add D0001")).cart;
    const two = await edit(one, 2);
    expect(two.tools).toEqual(["edit_cart"]);
    expect(two.cart.total_paise).toBe(9000);
    expect((await edit(one, 0)).cart.items[0].quantity).toBe(2);
    expect((await edit(two.cart, 20)).cart.items[0].quantity).toBe(2);
    const reduced = await edit(two.cart, 1);
    expect(reduced.cart.total_paise).toBe(5000);
    expect((await send("yes")).tools).not.toContain("place_order");
    expect((await edit(reduced.cart, 0)).cart.items).toHaveLength(0);
    for (const message of [
      "something spicy under 300",
      "something spicy under ₹300",
      "something spicy",
      "whats on menu",
      "show menu",
      "something under 200",
    ]) {
      const result = await send(message);
      expect(result.tools).toEqual(["view_cart", "search_restaurants"]);
      expect(result.reply).toContain("Paneer Bowl");
      expect(result.reply).toContain("₹100.00");
      expect(result.cart.constraints.budget_paise).toBe(50000);
      expect(result.cart.items).toHaveLength(0);
    }
    const cheap = await send("something under 110");
    expect(cheap.reply).not.toContain("Paneer Bowl");
    expect(cheap.reply).toContain("Green Tea");
    const meal = await send("a vegetarian dinner without peanuts under 500");
    expect(meal.tools).toEqual(["view_cart", "search_restaurants"]);
    expect(meal.reply).toContain("Which one");
    expect(meal.cart.constraints.exclude).toContain("peanut");
    expect(meal.cart.items).toHaveLength(0);
    await send("no");
    const saved = await send("set my budget to ₹400");
    expect(saved.tools).toContain("set_constraints");
    expect(saved.cart.constraints.budget_paise).toBe(40000);
    const huge = await send("add 99999999 D0001");
    expect(huge.reply).toContain("quantity limit");
    expect((await query("SELECT * FROM cart_items")).rows).toHaveLength(0);
    const first = await send("add D0001");
    expect(first.reply).toContain("₹50.00");
    expect(first.reply).toContain("10 min");
    const edited = await send("yes but make it two");
    expect(edited.tools).not.toContain("place_order");
    expect(edited.cart.items[0].quantity).toBe(2);
    expect(edited.reply).toContain("₹90.00");
    const confirm = await send("yes");
    expect(confirm.tools).toContain("place_order");
    expect(confirm.reply).not.toContain("Order placed");
    await send("add D0003");
    const swapped = await send("swap the drink");
    expect(swapped.cart.items.map((x: any) => x.dish_id).sort()).toEqual([
      "D0002",
      "D0003",
    ]);
    expect(
      swapped.cart.items.find((x: any) => x.dish_id === "D0002").quantity,
    ).toBe(2);
    const ambiguous = await send("make it two");
    expect(ambiguous.reply.match(/\?/g)).toHaveLength(1);
    expect(ambiguous.tools).toEqual(["view_cart"]);
    const allergy = await send("actually I'm allergic to sesame");
    expect(allergy.cart.issues.map((i: any) => i.code).sort()).toEqual([
      "ALLERGEN_RISK",
      "UNKNOWN_ALLERGENS",
    ]);
    expect(allergy.reply).toContain("Paneer Bowl");
    expect(allergy.reply).toContain("Lemon Juice");
    token = (await issue(pool, "a")).token;
    const next = await send("yes");
    expect(next.cart.constraints.exclude).toEqual(["peanut", "sesame"]);
    expect(next.tools).toEqual(["view_cart"]);
    expect((await query("SELECT * FROM orders")).rows).toHaveLength(0);
  } finally {
    await app.close();
    await db.close();
  }
}, 40000);

test("confirmation requires a successful receipt and exact yes", async () => {
  const state = {
    last: 0,
    pending: { version: 1, cart_id: "c", confirmation_id: "q" },
  };
  const cart = {
    version: 1,
    cart_id: "c",
    addresses: [],
    issues: [],
    items: [],
  };
  const send = () => {};
  const success = async (name: string) =>
    name === "view_cart" ? cart : { status: "placed", order_id: "receipt" };
  expect(await turn("yes", { ...state }, success, send)).toContain("receipt");
  await expect(
    turn("yes", { ...state }, async () => cart, send),
  ).rejects.toThrow("No receipt");
});
