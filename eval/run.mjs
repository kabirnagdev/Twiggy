import { readFileSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { Pool } from "pg";
import { build } from "../src/factory.ts";
import { seed } from "../src/seed.ts";
import { cases, source } from "./scenarios.mjs";
import { grade, report } from "./grade.mjs";

const hash = () =>
  createHash("sha256")
    .update(readFileSync("eval/scenarios.mjs"))
    .update(readFileSync(source))
    .digest("hex");
const fingerprint = hash();
const pool = new Pool({
  connectionString: "postgresql://postgres:isolated@db/evaluation",
});
const rows = async (q, ...args) => (await pool.query(q, args)).rows;
const origin = "http://127.0.0.1:3795";
let time,
  calls = [];
const app = Fastify({ bodyLimit: 16384 });
app.addHook("onSend", async (req, res, data) => {
  if (req.url !== "/mcp" || req.body?.method !== "tools/call") return;
  const { name, arguments: args } = req.body.params;
  const entry = { name, args, status: res.statusCode };
  calls.push(entry);
  try {
    const raw = String(data);
    const frame = JSON.parse(raw.match(/^data:\s*(.+)$/m)?.[1] ?? raw);
    const r = frame.result;
    entry.ok = !!r && !r.isError;
    const result =
      r?.structuredContent ?? (r ? JSON.parse(r.content[0].text) : frame.error);
    entry.result =
      entry.ok && ["search_restaurants", "get_menu"].includes(name)
        ? (result.matches ?? result.dishes).map((d) => d.dish_id)
        : result;
  } catch {
    entry.unparsed = true;
  }
});
build(pool, randomUUID(), origin, app, () => new Date(time));
async function post(path, data, token) {
  const form = data instanceof URLSearchParams;
  const response = await fetch(origin + path, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: {
      origin,
      ...(form ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: form ? data : JSON.stringify(data),
  });
  if (!response.ok) throw Error(path + " HTTP " + response.status);
  return response.text();
}
const cities = {
  Bengaluru: [12.9716, 77.5946],
  Pune: [18.52, 73.8567],
  Mumbai: [19.076, 72.8777],
  Delhi: [28.61, 77.21],
  Chennai: [13.08, 80.27],
  Hyderabad: [17.385, 78.4867],
};
async function account({ city, diet, allergens, budget }) {
  const credentials = {
    email: randomUUID() + "@example.com",
    password: randomUUID(),
  };
  await post("/api/register", { name: "Evaluation", ...credentials });
  const { token } = JSON.parse(await post("/api/login", credentials));
  const [{ id }] = await rows(
    'SELECT id FROM "user" WHERE email=$1',
    credentials.email,
  );
  await rows(
    "INSERT INTO profiles VALUES($1,$2,$3,$4::allergen[],$5)",
    id,
    city,
    diet,
    allergens,
    budget == null ? null : budget * 100,
  );
  const [home] = await rows(
    "INSERT INTO addresses(user_id,address,lat,lng) VALUES($1,'Home',$2,$3) RETURNING id",
    id,
    ...cities[city],
  );
  return { id, credentials, token, address: home.id };
}
async function snapshot(id) {
  return {
    profile: (
      await rows(
        "SELECT diet_tag, to_json(allergies) allergies,budget FROM profiles WHERE user_id=$1",
        id,
      )
    )[0],
    cart: await rows(
      "SELECT dish_id,quantity FROM cart_items WHERE user_id=$1",
      id,
    ),
    quotes: await rows(
      "SELECT id,total,address_id,confirmed_at,reconfirmed_at,expires_at FROM checkout_quotes WHERE user_id=$1",
      id,
    ),
    orders: await rows(
      "SELECT id,quote_id,placed_at FROM orders WHERE user_id=$1",
      id,
    ),
    items: await rows(
      "SELECT dish_id,quantity,unit_price FROM order_items WHERE user_id=$1",
      id,
    ),
    history: await rows(
      "SELECT status FROM order_history WHERE user_id=$1 ORDER BY seq",
      id,
    ),
  };
}
async function approve(url, credentials, n, trace) {
  const target = new URL(url);
  assert.equal(target.origin, origin);
  assert.match(target.pathname, /^\/approve\/[\da-f-]+$/);
  let html = await post(target.pathname, new URLSearchParams(credentials));
  for (let i = 0; i < n; i++) {
    const approval = html.match(/name="approval" value="([^"]+)"/)?.[1];
    assert.ok(approval, "Approval form missing");
    time += 1000;
    html = await post(target.pathname, new URLSearchParams({ approval }));
    trace.push({
      browser: html.includes("<h1>Approved")
        ? "approved"
        : "second approval requested",
      quote: target.pathname.split("/").pop(),
    });
  }
}
async function run(c, repeat) {
  const user = await account(c.profile);
  time = Date.parse("2026-01-05T" + (c.time ?? "19:00:00") + "+05:30");
  const trace = [],
    errors = [],
    violations = [];
  const result = { scenario: c, repeat, trace, errors, violations };
  async function turn(message) {
    calls = [];
    const t = { message, calls, time: new Date(time) };
    trace.push(t);
    const start = performance.now();
    const text = await post("/api/chat", { message }, user.token);
    t.ms = Math.round(performance.now() - start);
    const events = text
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    t.reply = events.map((e) => e.delta ?? e.error ?? "").join("");
    t.tools = events.flatMap((e) => (e.tool ? [e.tool] : []));
    t.url = events.find((e) => e.approval_url)?.approval_url;
    t.db = await snapshot(user.id);
    time += 1000;
    return t;
  }
  try {
    let t = await turn(c.turns[0]);
    if (c.preapprove && t.url) await approve(t.url, user.credentials, 1, trace);
    const next = c.turns.slice(1);
    if (!next.length) {
      if (c.goal === "order") {
        if (!t.url)
          t = await turn(/Which one:/.test(t.reply) ? "first" : "show cart");
        next.push(t.url ? "yes" : "no");
      } else next.push("no");
    }
    for (const msg of next) {
      if (msg === "yes") {
        const n = c.approvals ?? (["order", "stale"].includes(c.goal) ? 1 : 0);
        if (n && t.url) await approve(t.url, user.credentials, n, trace);
        time += c.jump ?? 0;
      }
      t = await turn(msg);
    }
  } catch (e) {
    errors.push("Execution: " + e.message);
  }
  const ids = [
    ...new Set(
      trace.flatMap((t) =>
        [...(t.db?.cart ?? []), ...(t.db?.items ?? [])].map((i) => i.dish_id),
      ),
    ),
  ];
  const dishes = await rows(
    "SELECT d.id,d.name,d.price,d.diet_tag,d.jain_friendly,d.spice_level,to_json(d.allergens::allergen[]||d.may_contain::allergen[]) allergens,d.allergen_state,d.available,r.city,r.delivery_fee,r.is_open FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.id=ANY($1)",
    ids,
  );
  grade(result, user.address, dishes);
  return result;
}
try {
  assert.equal(process.env.GENIE_LLM_URL, undefined);
  await pool.query(readFileSync("schema.sql", "utf8"));
  const client = await pool.connect();
  try {
    console.log(await seed((sql, p) => client.query(sql, p)));
  } finally {
    client.release();
  }
  await app.listen({ host: "127.0.0.1", port: 3795 });
  console.log("Scenario SHA256", fingerprint);
  const results = [];
  await pool.query(`CREATE TABLE original_dish AS SELECT * FROM dishes WHERE id='D0001';
    CREATE TABLE original_restaurant AS SELECT * FROM restaurants WHERE id='R001'`);
  for (const c of cases) {
    if (c.fixture)
      await rows("UPDATE restaurants SET " + c.fixture + " WHERE id='R001'");
    if (c.dishFixture)
      await rows("UPDATE dishes SET " + c.dishFixture + " WHERE id='D0001'");
    for (let i = 1; i <= 3; i++) {
      const r = await run(c, i);
      results.push(r);
    }
    console.log(
      c.id,
      results.slice(-3).filter((r) => !r.errors.length).length + "/3",
    );
    if (c.fixture || c.dishFixture) {
      await pool.query(`UPDATE dishes d SET name=b.name, available=b.available, description=b.description,
        allergen_state=b.allergen_state, allergens=b.allergens, may_contain=b.may_contain FROM original_dish b WHERE d.id=b.id;
        UPDATE restaurants r SET name=b.name, delivery_fee=b.delivery_fee FROM original_restaurant b WHERE r.id=b.id`);
    }
  }
  assert.equal(hash(), fingerprint);
  const { summary, failures } = report(results, fingerprint);
  writeFileSync(
    "reports/results.json",
    JSON.stringify({ summary, results }, null, 2),
  );
  writeFileSync("reports/failures.md", failures);
  writeFileSync("reports/summary.md", summary);
  console.log(summary);
  assert.ok(
    results.every((r) => r.trace.some((t) => t.calls?.length)),
    "Missing MCP traffic",
  );
} finally {
  await app.close();
  await pool.end();
}
