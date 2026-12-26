import { chromium } from "playwright-core";
import { PGlite } from "@electric-sql/pglite";
import { readFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { build } from "../src/factory.ts";
import { seed } from "../src/seed.ts";
import Fastify from "fastify";

delete process.env.GENIE_MODEL;
delete process.env.GENIE_LLM_URL;
const db = new PGlite();
const query = async (sql, args = []) => {
  if (typeof sql !== "string") sql = sql.text;
  const r = await db.query(sql, args);
  return {
    ...r,
    command: sql.split(" ")[0].toUpperCase(),
    rowCount: r.affectedRows,
  };
};
const pool = { query, connect: async () => ({ query, release() {} }) };
const app = Fastify();
let browser;
let now = Date.parse("2026-01-05T13:00:00+05:30");
const dir = "eval-results/ui";
await mkdir(dir, { recursive: true });
try {
  await db.exec(await readFile("schema.sql", "utf8"));
  await seed(query);
  // Reserve the actual origin before building the approval handler.
  const { createServer } = await import("node:net");
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  build(
    pool,
    randomBytes(32).toString("hex"),
    origin,
    app,
    () => new Date(now),
    true,
  );
  await app.listen({ host: "127.0.0.1", port });
  browser = await chromium.launch({
    channel: existsSync(
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    )
      ? "msedge"
      : "chrome",
    headless: true,
    args: ["--disable-background-networking"],
  });
  const ctx = await browser.newContext();
  await ctx.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  const p = await ctx.newPage();
  p.setDefaultTimeout(8000);
  const errors = [];
  p.on("pageerror", (e) => {
    errors.push(e.message);
    console.log(e.message);
  });
  p.on("response", (r) => {
    if (r.status() >= 400)
      console.log(
        new URL(r.url()).pathname.split("/").slice(0, 3).join("/"),
        r.status(),
      );
  });
  const click = (selector) => p.locator(selector).first().click();
  const ready = async () => {
    await p.locator("#progress").waitFor({ state: "hidden" });
    if (await p.locator("#notice:not(.good)").isVisible())
      throw Error(await p.locator("#notice").textContent());
  };
  const sizes = [360, 768, 1440];
  async function shots(name) {
    for (const width of sizes) {
      await p.setViewportSize({ width, height: width === 360 ? 800 : 960 });
      await p.evaluate(() => window.scrollTo(0, 0));
      const layout = await p.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - innerWidth,
          top: box(".brand").top,
          edge: box("header").left - box("main").left,
          delta: box("#cart").top - box("#workspace").top,
          heading:
            box("#workspace > :not([hidden]) h1").top - box("#cart h2").top,
        };
      });
      console.log(name, width, layout);
      assert.equal(layout.overflow, 0);
      assert.equal(await p.locator("header .github svg").isVisible(), true);
      assert.equal(await p.locator("footer").isVisible(), true);
      assert.match(
        await p.locator("footer").innerText(),
        /Built by Kabir Nagdev/,
      );
      assert.equal(
        await p.locator("header a.github").getAttribute("href"),
        "https://github.com/kabirnagdev/Twiggy",
      );
      assert.ok(layout.top >= 0);
      assert.equal(layout.edge, 0);
      if (width > 740) {
        assert.equal(layout.delta, 0);
        assert.ok(Math.abs(layout.heading) < 1);
      }
      await p.screenshot({
        path: dir + "/" + name + "-" + width + ".png",
        fullPage: name === "login",
      });
    }
  }
  await p.goto(origin);
  await shots("login");
  const email = "browser@example.invalid",
    password = randomBytes(16).toString("hex");
  const login = async () => {
    await p.fill("#login [name=email]", email);
    await p.fill("#password", password);
    await p.press("#password", "Enter");
    await ready();
  };
  await click("#signup");
  await click("#signin");
  await click("#toggle");
  await click("#toggle");
  await click("#signup");
  await p.fill("#login [name=name]", "Browser Test");
  await login();
  await p.fill("[name=address]", "Local test address");
  await p.selectOption("#profile [name=city]", "Bengaluru");
  await p.selectOption("#profile [name=diet]", "veg");
  assert.equal(await p.locator("[name=lat],[name=lng]").count(), 0);
  await p.screenshot({ path: dir + "/preferences.png", fullPage: true });
  await p.fill("[name=budget]", "10000");
  await p.fill("#profile [name=password]", password);
  await click("#profile button");
  await ready();
  const account = async (selector) => {
    await click("#account summary");
    await click(selector);
  };
  await account("#logout");
  await p.locator("#login").waitFor();
  await login();
  await p.locator("#results article button").first().waitFor();
  await shots("browse");
  await click("#flavours button");
  await ready();
  await click("#filters button[type=reset]");
  await ready();
  await click("#filters button:not([type=reset])");
  await ready();
  await click("#results article button");
  await ready();
  await click("#menu > button");
  await ready();
  await click("#results article button");
  await ready();
  await click("#menu article button");
  await ready();
  await click("#jump");
  await click(".controls button[aria-label^=Remove]");
  await ready();
  await click("#menu article button");
  await ready();
  p.once("dialog", (d) => d.accept());
  await click("#clear");
  await ready();
  await click("#menu article button");
  await ready();
  await click(".controls button[aria-label^=Increase]");
  await ready();
  assert.equal(await p.locator(".controls span").innerText(), "2");
  await click(".controls button[aria-label^=Decrease]");
  await ready();
  await shots("menu");
  await click("#preview");
  await ready();
  await shots("review");
  const popup = ctx.waitForEvent("page", { timeout: 8000 });
  await click("#review a");
  const review = await popup;
  review.setDefaultTimeout(8000);
  await review.fill("[name=email]", email);
  await review.fill("[name=password]", password);
  await review.click("button");
  await review.getByText("Review before approving").waitFor();
  await review.click("button");
  await review.getByText("Approved", { exact: true }).waitFor();
  await review.close();
  const count = async () =>
    (await query("SELECT count(*)::int AS n FROM orders")).rows[0].n;
  assert.equal(await count(), 0);
  await click("#review button");
  await ready();
  assert.equal(await count(), 1);
  await p.getByText(/Order placed/).waitFor();
  await account('[data-page="orders"]');
  await ready();
  await click("#orders article button");
  await ready();
  await p.getByText("Cancel order", { exact: true }).waitFor();
  p.once("dialog", (d) => d.dismiss());
  await p.getByText("Cancel order", { exact: true }).click();
  await ready();
  now += 120000;
  await click("#orders > button");
  await ready();
  await click("#orders article button");
  await ready();
  await p.getByText(/placed → accepted → preparing/).waitFor();
  await account('[data-page="settings"]');
  await ready();
  await p.selectOption("#profile [name=city]", "Delhi");
  await p.check("#profile [value=dairy]");
  await p.fill("#profile [name=password]", password);
  await click("#profile button");
  await ready();
  await click('[data-page="chat"]');
  await ready();
  const ask = async (message) => {
    await p.fill("#ask input", message);
    await click("#ask button");
    await p.locator("#progress").waitFor({ state: "hidden" });
  };
  for (const message of ["something spicy under ₹300", "something spicy"]) {
    await ask(message);
    await ready();
    assert.match(
      await p.locator("#history p").last().innerText(),
      /Schezwan Fried Rice/,
    );
    assert.match(await p.locator("#limits").innerText(), /Avoid dairy/);
    assert.equal(
      await p.locator("#trace").innerText(),
      "Tools · view_cart → search_restaurants",
    );
    assert.equal(await p.locator("#lines .line").count(), 0);
  }
  await p.route("**/api/chat", (r) => r.abort(), { times: 1 });
  await ask("something spicy");
  assert.match(
    await p.locator("#history p").last().innerText(),
    /Retry your message/,
  );
  await ask("something spicy under ₹1");
  await ready();
  assert.match(
    await p.locator("#history p").last().innerText(),
    /No eligible match.*no dairy/,
  );
  await click('[data-page="browse"]');
  await ready();
  await account('[data-page="tokens"]');
  await ready();
  await p.fill("#issue input", password);
  await click("#issue button");
  await ready();
  await p.locator("#issued code").waitFor();
  p.once("dialog", (d) => d.accept());
  await click("#tokenList button");
  await ready();
  assert.equal(
    (
      await query(
        "SELECT count(*)::int n FROM api_tokens WHERE revoked_at IS NULL",
      )
    ).rows[0].n,
    1,
  );
  await p.fill("#issue input", password);
  await click("#issue button");
  await ready();
  await p.locator("#issued code").waitFor();
  await click("#issued button");
  await ready();
  await p.fill("#issue input", password);
  await click("#issue button");
  await ready();
  await query(
    "UPDATE api_tokens SET issued_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id<>(SELECT id FROM api_tokens ORDER BY issued_at DESC LIMIT 1)",
  );
  await click('[data-page="chat"]');
  await p.locator("#login").waitFor();
  assert.equal(await p.locator("#issued code").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: local signup, login, basket, approval, simulated order, status and tokens",
  );
} finally {
  await browser?.close();
  await app.close();
  await db.close();
}
