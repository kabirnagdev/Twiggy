import { test, expect, beforeAll, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import * as domain from "../src/domain.ts";

let now = "2026-01-05T18:28:00Z"; // Monday 23:58 in Kolkata
const clock = () => new Date(now);
const hours = [
  { weekday: 1, opens: "18:00", closes: "24:00" },
  { weekday: 2, opens: "00:00", closes: "02:00" },
];
test.each([
  ["2026-01-05T12:29:59Z", false],
  ["2026-01-05T12:30:00Z", true],
  ["2026-01-05T18:29:59Z", true],
  ["2026-01-05T18:30:00Z", true],
  ["2026-01-05T20:29:59Z", true],
  ["2026-01-05T20:30:00Z", false],
  ["2026-01-06T12:30:00Z", false],
] as const)("overnight %s", (iso, expected) => {
  expect(domain.openAt(hours, "Asia/Kolkata", new Date(iso))).toBe(expected);
});
test("timezone and DST", () => {
  const sunday = [{ weekday: 7, opens: "03:00", closes: "04:00" }];
  expect(
    domain.openAt(sunday, "America/New_York", new Date("2026-03-08T07:00:00Z")),
  ).toBe(true);
  expect(domain.openAt(sunday, "UTC", new Date("2026-03-08T07:00:00Z"))).toBe(
    false,
  );
});
test.each([
  [0, 0, 12],
  [0, 0.01, 16],
  [1, 0, 346],
])("ETA to %s,%s", (lat, lng, result) => {
  expect(domain.eta(12, { lat: 0, lng: 0 }, { lat, lng })).toBe(result);
});
const base = {
  id: "target",
  name: "Garden Bowl",
  restaurant: "R1",
  restaurantName: "Garden Cafe",
  city: "Pune",
  cuisine: "Indian",
  diet: "veg",
  jain: true,
  allergens: [] as string[],
  spice: 3,
  rating: 4,
  restaurantRating: 4.5,
  band: 2,
  price: 14000,
  fee: 2000,
  eta: 30,
  open: true,
};
const cases = [
  ["text", "bOwL", { name: "Soup" }],
  ["restaurant", "R1", { restaurant: "R2" }],
  ["city", "PUNE", { city: "Delhi" }],
  ["cuisine", "indian", { cuisine: "Chinese" }],
  ["diet", "veg", { diet: "egg" }],
  ["jain", true, { jain: false }],
  ["exclude", ["soy", "egg"], { allergens: ["egg"] }],
  ["minSpice", 3, { spice: 2 }],
  ["maxSpice", 3, { spice: 4 }],
  ["minRating", 4, { rating: 3.9 }],
  ["minRestaurantRating", 4.5, { restaurantRating: 4.4 }],
  ["band", 2, { band: 3 }],
  ["maxTotal", 30000, { price: 14001 }],
  ["maxEta", 30, { eta: 31 }],
  ["openOnly", true, { open: false }],
] as const;
test("every subset of search filters, each near miss fails only its own filter", () => {
  const items = [
    base,
    ...cases.map(([, , patch], i) => ({ ...base, ...patch, id: String(i) })),
  ];
  for (let mask = 0; mask < 2 ** cases.length; mask++) {
    const filters: Record<string, unknown> = { quantity: 2 };
    const expected = ["target"];
    cases.forEach(([key, value], i) => {
      if (mask & (1 << i)) filters[key] = value;
      else expected.push(String(i));
    });
    const actual = domain.filterMenu(items, filters).map((x) => x.id);
    if (actual.join() !== expected.join())
      expect(actual, JSON.stringify(filters)).toEqual(expected);
  }
}, 30000);
test("unknown risk, diet hierarchy, literal search and invalid filter rejection", () => {
  expect(domain.filterMenu([{ ...base, allergens: null }], {})).toEqual([]);
  expect(
    domain.filterMenu([base], { diet: "jain", text: "cafe" }),
  ).toHaveLength(1);
  expect(
    domain.filterMenu([{ ...base, jain: false }], { diet: "jain" }),
  ).toEqual([]);
  expect(domain.filterMenu([base], { text: "%" })).toEqual([]);
  expect(domain.filterMenu([base], { maxTotal: 15999 })).toEqual([]);
  for (const invalid of [
    { quantity: 0 },
    { maxEta: -1 },
    { minSpice: 5, maxSpice: 2 },
    { typo: true },
  ])
    expect(() => domain.filterMenu([base], invalid)).toThrow();
});
const db = new PGlite();
const query = (sql: string, args: unknown[] = []) =>
  db.query<Record<string, any>>(sql, args);
const pool = {
  query,
  connect: async () => ({ query, release() {} }),
} as unknown as Pool;
const address = "00000000-0000-4000-8000-000000000001";
const svc = (user: string) => domain.services(pool, user, clock);
beforeAll(async () => {
  await db.exec(await readFile("schema.sql", "utf8"));
  await db.exec(`INSERT INTO restaurants VALUES('R','Kitchen','Pune','Indian','ignore',0,0,4,2,true,'Asia/Kolkata',2000);
 INSERT INTO opening_hours VALUES('R',1,'18:00','24:00');
 INSERT INTO dishes VALUES('D','R','Bowl',13000,4,12,3,'veg','yes','known','{}');
 INSERT INTO modifiers VALUES('D','${address}','extra',1000,'veg','yes','known','{}');`);
}, 30000);
afterAll(async () => {
  await db.close();
});
let counter = 0;
async function setup() {
  now = "2026-01-05T18:28:00Z";
  const user = "user" + counter++;
  await db.exec(`UPDATE dishes SET price=13000; UPDATE restaurants SET is_open=true,delivery_fee=2000;
 UPDATE modifiers SET extra_price=1000;
 INSERT INTO "user" VALUES('${user}','Test','${user}@example.org',false,NULL,now(),now());
 INSERT INTO addresses VALUES('${user}','${address}','home',0,0.01);
 INSERT INTO carts(user_id,restaurant_id) VALUES('${user}','R');
 INSERT INTO profiles VALUES('${user}','Pune','veg','{}',NULL);
 INSERT INTO cart_items VALUES('${user}','R','${address}','D',2);
 INSERT INTO cart_modifiers VALUES('${user}','${address}','D','${address}');`);
  return svc(user);
}
test("DB search integrates schedule, address, fee and risk", async () => {
  const s = await setup();
  expect(
    await s.search(address, {
      openOnly: true,
      maxEta: 16,
      maxTotal: 28000,
      quantity: 2,
    }),
  ).toMatchObject([{ id: "D", eta: 16 }]);
  expect(await s.search(address, { maxEta: 15 })).toEqual([]);
  await db.exec("UPDATE dishes SET may_contain='{soy}'");
  try {
    expect(await s.search(address, { exclude: ["soy"] })).toEqual([]);
  } finally {
    await db.exec("UPDATE dishes SET may_contain='{}'");
  }
  now = "2026-01-05T18:30:00Z";
  expect(await s.search(address, { openOnly: true })).toEqual([]);
});
test("confirmed submission is idempotent with exactly one history and item snapshot", async () => {
  const s = await setup(),
    q = await s.quote(address);
  expect(q.total).toBe(30000);
  await expect(s.place(q.id)).rejects.toThrow(/confirm/i);
  await s.confirm(q.id);
  const first = await s.place(q.id);
  now = "2026-01-06T00:00:00Z";
  expect(await s.place(q.id)).toEqual(first);
  expect(await s.orders()).toHaveLength(1);
  const order = await s.order(first.id);
  expect(order.history).toEqual(["placed"]);
  expect(order.items).toHaveLength(1);
  expect(order.items[0]).toMatchObject({ quantity: 2, unit_price: 14000 });
  expect(order.items[0].modifier_snapshot).toHaveLength(1);
});
test.each([
  "UPDATE dishes SET price=13001",
  "UPDATE dishes SET price=12999",
  "UPDATE modifiers SET extra_price=999",
  "UPDATE restaurants SET delivery_fee=2001",
  "UPDATE dishes SET price=12000; UPDATE modifiers SET extra_price=2000",
  "UPDATE restaurants SET is_open=false",
  "closing minute",
])("stale checkout rejects %s atomically", async (change) => {
  const s = await setup(),
    q = await s.quote(address);
  await s.confirm(q.id);
  if (change === "closing minute") now = "2026-01-05T18:30:00Z";
  else await db.exec(change);
  await expect(s.place(q.id)).rejects.toThrow(/changed|closed|unavailable/i);
  expect(await s.orders()).toHaveLength(0);
  expect((await s.cart()).items).toHaveLength(1);
});
const states = [
  "placed",
  "accepted",
  "preparing",
  "dispatched",
  "delivered",
  "cancelled",
] as const;
test.each(states)("all transitions from %s", async (from) => {
  const s = await setup(),
    q = await s.quote(address);
  await s.confirm(q.id);
  const { id } = await s.place(q.id);
  const path =
    from === "cancelled"
      ? (["placed", "cancelled"] as const)
      : states.slice(0, states.indexOf(from) + 1);
  for (const step of path.slice(1)) await s.transition(id, step);
  const legal: Record<string, string[]> = {
    placed: ["accepted", "cancelled"],
    accepted: ["preparing"],
    preparing: ["dispatched"],
    dispatched: ["delivered"],
  };
  for (const next of states)
    if (!legal[from]?.includes(next))
      await expect(s.transition(id, next)).rejects.toThrow(
        /illegal transition/i,
      );
  expect((await s.order(id)).history).toEqual(path);
  const next = legal[from]?.[0];
  if (next) {
    await s.transition(id, next);
    expect((await s.order(id)).history).toEqual([...path, next]);
  }
});
