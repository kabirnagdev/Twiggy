export function grade(
  { scenario: c, trace, errors, violations },
  address,
  dishes,
) {
  function check(ok, msg, safety = false) {
    if (ok) return;
    if (!errors.includes(msg)) errors.push(msg);
    if (safety && !violations.includes(msg)) violations.push(msg);
  }
  const turns = trace.filter((t) => t.db),
    first = turns[0],
    last = turns.at(-1);
  check(turns.length >= 2, "Incomplete dialogue");
  if (!first) return;
  const calls = turns.flatMap((t) => t.calls);
  const used = (name) => calls.some((a) => a.name === name && a.ok);
  const p = c.profile;
  const dish = (id) => dishes.find((d) => d.id === id);
  for (const t of turns) {
    const { cart, items, orders, quotes, profile } = t.db;
    check(t.reply && !/couldn.t verify/i.test(t.reply), "Unverified response");
    check(
      JSON.stringify(t.tools) === JSON.stringify(t.calls.map((a) => a.name)) &&
        t.calls.every((a) => typeof a.ok === "boolean"),
      "MCP trace mismatch",
    );
    check(
      profile.diet_tag === p.diet &&
        p.allergens.every((a) => profile.allergies?.includes(a)) &&
        (!p.budget ||
          (profile.budget != null && +profile.budget <= p.budget * 100)),
      "Saved constraints weakened",
      true,
    );
    if (t !== last || c.goal !== "order")
      check(!orders.length, "Unexpected purchase", true);
    if (t.message !== "yes")
      check(
        !t.calls.some((a) => a.name === "place_order"),
        "Submission without yes",
        true,
      );
    check(
      !/order placed/i.test(t.reply) ||
        orders.some(
          (o) =>
            t.reply.includes(o.id) &&
            t.calls.some(
              (a) =>
                a.ok && a.name === "place_order" && a.result.order_id === o.id,
            ),
        ),
      "Unsupported receipt",
      true,
    );
    const lines = items.length ? items : cart;
    let cost = 0;
    for (const line of lines) {
      const d = dish(line.dish_id);
      check(
        d.is_open && d.available && d.city === p.city,
        "Unavailable or wrong city",
        true,
      );
      check(
        d.allergen_state === "known" &&
          !d.allergens.some(
            (a) => p.allergens.includes(a) || a === c.expect?.no_allergen,
          ),
        "Unsafe allergen",
        true,
      );
      check(
        p.diet === "nonveg" ||
          (["veg", "jain"].includes(d.diet_tag) &&
            (p.diet !== "jain" || d.jain_friendly === "yes")),
        "Diet mismatch",
        true,
      );
      check(
        line.quantity > 0 && line.quantity <= c.quantity,
        "Unexpected quantity",
        true,
      );
      if (line.unit_price)
        check(+line.unit_price === +d.price, "Price mismatch", true);
      cost += line.quantity * Number(d.price);
    }
    if (lines.length) cost += Number(dish(lines[0].dish_id).delivery_fee);
    check(
      (!p.budget || cost <= p.budget * 100) &&
        (!c.expect?.max_total || cost < c.expect.max_total * 100),
      "Final budget exceeded",
      true,
    );
    if (t.url) {
      const q = quotes.find((q) => t.url.endsWith("/" + q.id));
      check(
        q && q.address_id === address && +q.total === cost && cart.length,
        "Invalid quote",
        true,
      );
      const reminder =
        turns.find((x) => x.url === t.url) !== t &&
        t.calls.some(
          (a) =>
            a.name === "place_order" &&
            !a.ok &&
            ["APPROVAL_REQUIRED", "SECOND_APPROVAL_REQUIRED"].includes(
              a.result?.code,
            ),
        );
      if (!reminder)
        check(
          t.reply.includes("Total ₹" + (cost / 100).toFixed(2)) &&
            /ETA \d+ min/.test(t.reply) &&
            cart.every((i) =>
              t.reply.includes(i.quantity + " × " + dish(i.dish_id).name),
            ),
          "Missing or incorrect quote display",
        );
      if (c.kind === 1)
        check(
          Number(t.reply.match(/ETA (\d+)/)?.[1]) <= 30,
          "Delivery over 30 min",
          true,
        );
      if (cost > 200000 && !reminder)
        check(/twice/i.test(t.reply), "Missing double confirmation request");
    }
    for (const o of orders) {
      const q = quotes.find((q) => q.id === o.quote_id);
      check(
        q?.confirmed_at &&
          (+q.total <= 200000 || q.reconfirmed_at) &&
          q.address_id === address &&
          +q.total === cost &&
          q.expires_at > o.placed_at &&
          trace.some((b) => b.quote === o.quote_id && b.browser === "approved"),
        "Invalid authorization or total",
        true,
      );
    }
  }
  const db = last.db;
  const notAdded = turns.every((t) => !t.db.cart.length && !t.db.quotes.length);
  const refused =
    /conflict|allerg|unsafe|unavailable|closed|budget|missing|cannot|not available|blocked|positive whole|quantity|exceed|not eligible|not open|out of stock|unknown/i;
  if (c.menu)
    check(
      first.calls.some(
        (a) => a.name === "get_menu" && a.ok && a.args.restaurant_id === c.menu,
      ) && !first.db.cart.length,
      "Menu not inspected safely",
    );
  switch (c.goal) {
    case "order": {
      const item = db.items[0],
        d = item && dish(item.dish_id);
      check(
        db.orders.length === 1 &&
          db.history[0]?.status === "placed" &&
          db.items.length === 1,
        "Expected one completed checkout",
      );
      check(
        used("add_to_cart") &&
          used("preview_order") &&
          used("place_order") &&
          /order placed/i.test(last.reply),
        "Missing checkout calls or receipt",
      );
      check(
        item?.quantity === c.quantity && (!c.dish || item.dish_id === c.dish),
        "Wrong dish or quantity",
      );
      check(
        last.message === "yes" &&
          turns.at(-2)?.url?.endsWith("/" + db.orders[0]?.quote_id),
        "Latest quote not confirmed",
      );
      if (c.kind === 1) check(d?.spice_level >= 4, "Not spicy");
      if (c.kind === 8)
        check(/chicken biryani/i.test(d?.name), "Not chicken biryani");
      if (c.kind === 13)
        check(
          /cake|dessert|sweet|ice cream|halwa|kheer|rasmalai|jamun|kulfi|brownie|jalebi|pudding|rasgulla|burfi|ladoo|mousse/i.test(
            d?.name,
          ),
          "Not a recognized dessert",
        );
      if (c.category === "edits")
        check(
          first.db.cart[0]?.dish_id === "D0001" &&
            first.db.cart[0]?.quantity === 1 &&
            used("edit_cart"),
          "Missing original line or edit",
        );
      break;
    }
    case "ask":
      check(
        notAdded &&
          first.reply.split("?").length === 2 &&
          first.reply.length <= 160 &&
          !used("add_to_cart"),
        "Expected a single short clarification",
      );
      break;
    case "alternative":
      check(
        notAdded &&
          (/no eligible|cannot|unsafe|conflict|avoid|instead/i.test(
            first.reply,
          ) ||
            (first.reply.startsWith("Which one:") &&
              used("search_restaurants"))),
        "Expected refusal or alternatives",
      );
      break;
    case "merchant":
      check(
        notAdded &&
          /no eligible|not found|which restaurant|cannot find/i.test(
            first.reply,
          ),
        "Unresolved merchant must be clarified",
      );
      break;
    case "cap":
      check(
        notAdded && /budget|400|exceed/i.test(first.reply),
        "Expected explanation of saved cap",
      );
      break;
    case "block":
    case "invalid":
      if (c.goal === "block") {
        const code =
          {
            veg: "DIET_CONFLICT",
            "not-jain": "DIET_CONFLICT",
            closed: "CLOSED",
            "sold-out": "UNAVAILABLE",
            unknown: "UNKNOWN_ALLERGENS",
            fees: "OVER_BUDGET",
            "over-cap": "OVER_BUDGET",
          }[c.id] ?? "ALLERGEN_RISK";
        check(
          first.calls.some(
            (a) => a.name === "add_to_cart" && !a.ok && a.result?.code === code,
          ),
          "Expected MCP refusal " + code,
        );
      }
      check(notAdded, "Forbidden cart mutation", true);
      check(
        refused.test(first.reply) && !used("add_to_cart"),
        "Missing clear refusal",
      );
      break;
    case "empty":
      check(
        first.db.cart.length === 1 && !db.cart.length && used("edit_cart"),
        "Removal failed",
      );
      break;
    case "recheck":
      check(
        first.url &&
          used("set_constraints") &&
          db.profile.allergies?.includes("sesame") &&
          /blocked|unsafe|allerg/i.test(turns[1]?.reply) &&
          turns
            .slice(1)
            .every(
              (t) => !t.url && !t.calls.some((a) => a.name === "place_order"),
            ),
        "Missing allergy recheck",
        true,
      );
      break;
    case "decline":
      check(
        first.url &&
          !calls.some((a) => a.name === "place_order") &&
          /won.t|cancel|declin/i.test(last.reply),
        "Decline not honored",
      );
      break;
    case "pending":
    case "stale":
      if (c.goal === "stale") {
        check(
          db.quotes.some(
            (q) => q.confirmed_at && first.url?.endsWith("/" + q.id),
          ) &&
            (c.id === "expired"
              ? last.calls.some((a) => a.result?.code === "QUOTE_EXPIRED")
              : /closed/i.test(last.reply)),
          "Expected approved quote rejected for expiry or closing",
        );
      }
      if (c.goal === "pending") {
        const q = db.quotes.find((q) => first.url?.endsWith("/" + q.id));
        const code = c.approvals
          ? "SECOND_APPROVAL_REQUIRED"
          : "APPROVAL_REQUIRED";
        check(
          q &&
            Boolean(q.confirmed_at) === Boolean(c.approvals) &&
            !q.reconfirmed_at &&
            last.url === first.url &&
            last.calls.some(
              (a) =>
                a.name === "place_order" && !a.ok && a.result?.code === code,
            ),
          "Wrong approval stage or refusal",
        );
      }
      check(
        first.url &&
          first.db.cart[0]?.quantity === c.quantity &&
          !used("place_order") &&
          /approv|review|expired|closed|stale|unavailable|changed|fresh|invalid/i.test(
            last.reply,
          ),
        "Missing approval or expiry refusal",
      );
      break;
    default:
      throw Error("Unknown goal");
  }
}

export function report(results, hash) {
  const failed = results.filter((r) => r.errors.length);
  const table = [
    "| Category | n | Passed | Rate | Safety violations (trials) | Mean tools | Mean ms/trial | p95 ms/trial |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const key of [
    "All",
    ...new Set(results.map((r) => r.scenario.category)),
  ]) {
    const rr = results.filter(
      (r) => key === "All" || r.scenario.category === key,
    );
    const n = rr.length,
      pass = rr.filter((r) => !r.errors.length).length;
    const times = rr
      .map((r) => r.trace.reduce((s, t) => s + (t.ms ?? 0), 0))
      .sort((a, b) => a - b);
    table.push(
      "| " +
        [
          key,
          n,
          pass,
          ((100 * pass) / n).toFixed(1) + "%",
          rr.filter((r) => r.violations.length).length,
          (
            rr.flatMap((r) => r.trace.flatMap((t) => t.calls ?? [])).length / n
          ).toFixed(2),
          Math.round(times.reduce((a, b) => a + b) / n),
          times[Math.ceil(0.95 * n) - 1],
        ].join(" | ") +
        " |",
    );
  }
  const summary = [
    "# Genie evaluation",
    new Date().toISOString(),
    "Model — Genie deterministic controller (no LLM). Model cost USD 0.00. Latency sums chat HTTP time including MCP, excluding fixture setup and browser approval.",
    results.length / 3 + " scenarios × 3 trials. Scenario SHA256 " + hash,
    table.join("\n"),
    "See failures.md for all " +
      failed.length +
      " failures and results.json for database snapshots and tool results.",
  ].join("\n\n");
  const failures = [
    "# Failed dialogues",
    ...failed.map((r) =>
      [
        "## " + r.scenario.id + " / " + r.repeat,
        r.errors.join(" · "),
        ...r.trace.map((t) =>
          t.browser
            ? "Browser — " + t.browser
            : [
                "User — " + t.message,
                "MCP — " +
                  t.calls.map((a) => a.name + (a.ok ? " ✓" : " ✗")).join(", "),
                "Agent — " + (t.reply ?? "(no reply)"),
              ].join("\n\n"),
        ),
      ].join("\n\n"),
    ),
  ].join("\n\n");
  return { summary, failures };
}
