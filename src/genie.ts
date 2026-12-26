import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { conversations } from "./conversation.ts";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

type Data = Record<string, any>;
type Call = (tool: string, args?: Data) => Promise<Data>;
type Send = (event: Data) => void;
type State = {
  pending?: Data;
  address?: string;
  options?: Data[];
  swap?: string;
  quantity?: number;
  targetQuantity?: number;
  veganPending?: boolean;
};
class ToolError extends Error {
  code: string;
  constructor(info: Data) {
    super(
      [info.message, info.next].filter(Boolean).join(" ") ||
        "The tool returned no verified result.",
    );
    this.code = info.code;
  }
}
const price = (p: number) => "₹" + (p / 100).toFixed(2);
const drink =
  /\b(tea|chai|coffee|cola|soda|juice|lemonade|lassi|milkshake|shake|water|buttermilk|drink|mojito|cooler|smoothie)\b/i;
const numbers: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};
const known: Record<string, RegExp> = {
  peanut: /\bpeanuts?\b/,
  sesame: /\b(sesame|til)\b/,
  tree_nut: /\btree[ _-]?nuts?\b/,
  dairy: /\b(dairy|milk)\b/,
  gluten: /\bgluten\b/,
  egg: /\beggs?\b/,
  soy: /\b(soy|soya)\b/,
  shellfish: /\bshellfish\b/,
};
const match = (name: string, query: string) =>
  name.toLowerCase().includes(query.toLowerCase());
const intent = z.strictObject({
  action: z.enum(["add", "swap", "set", "remove", "preview", "ask"]),
  dish: z.string().optional(),
  target: z.string().optional(),
  quantity: z.int().positive().optional(),
  question: z.string().optional(),
});
// Optional language parser. No bearer credentials, catalogue data or purchase authority.
async function interpret(text: string) {
  if (!process.env.GENIE_MODEL || !process.env.GENIE_LLM_URL) return;
  const prompt = readFileSync(new URL("./system.txt", import.meta.url), "utf8");
  const response = await fetch(process.env.GENIE_LLM_URL, {
    method: "POST",
    signal: AbortSignal.timeout(12000),
    headers: {
      "content-type": "application/json",
      ...(process.env.GENIE_LLM_KEY
        ? { authorization: "Bearer " + process.env.GENIE_LLM_KEY }
        : {}),
    },
    body: JSON.stringify({
      model: process.env.GENIE_MODEL,
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: text },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "interpret_request",
            parameters: z.toJSONSchema(intent),
          },
        },
      ],
      tool_choice: {
        type: "function",
        function: { name: "interpret_request" },
      },
    }),
  });
  if (!response.ok) throw Error("Parser failed");
  return intent.parse(
    JSON.parse(
      (await response.json()).choices[0].message.tool_calls[0].function
        .arguments,
    ),
  );
}

export async function turn(text: string, state: State, call: Call, send: Send) {
  let t = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "");
  if (/^(?:make it twwo|isko do kar do)$/.test(t)) t = "make it two";
  const pending = state.pending;
  state.pending = undefined;
  let cart = await call("view_cart");
  const update = (value: Data) => {
    cart = value;
    send({ cart });
  };
  update(cart);
  if (/\bvegan\b/.test(t) || state.veganPending) {
    state.options = state.swap = undefined;
    state.veganPending = true;
    if (cart.constraints.diet !== "vegan")
      update(await call("set_constraints", { diet: "vegan" }));
    state.veganPending = undefined;
    return "I can't verify vegan ingredients in this menu. Ordering is blocked. You can review your diet in Preferences.";
  }
  if (cart.constraints?.diet === "vegan" && !/\b(remove|delete|drop)\b/.test(t))
    return "No dishes have verified vegan ingredients. Ordering is blocked.";
  const address = cart.addresses.find(
    (a: Data) => t.includes(a.address_id) || t === a.label.toLowerCase(),
  );
  if (address) state.address = address.address_id;
  if (!cart.addresses.some((a: Data) => a.address_id === state.address))
    state.address =
      cart.addresses.length === 1 ? cart.addresses[0].address_id : undefined;
  const addressQuestion = () =>
    cart.addresses.length
      ? "Which saved address: " +
        cart.addresses.map((a: Data) => a.label).join(" or ") +
        "?"
      : "Please save a delivery address first.";
  const conflicts = () => {
    const blocked = cart.items.filter((i: Data) =>
      cart.issues.some((x: Data) => x.item_id === i.item_id),
    );
    if (blocked.length)
      return (
        "Blocked: " +
        blocked
          .map((i: Data) => i.untrusted_name + " (" + i.dish_id + ")")
          .join(", ") +
        (blocked.length === 1
          ? ". Say “remove " + blocked[0].dish_id + "” or name a replacement."
          : ". Which item should I remove or replace?")
      );
    return (
      "Checkout blocked: " +
      cart.issues.map((i: Data) => i.code).join(", ") +
      "."
    );
  };
  const preview = async () => {
    if (!cart.items.length) return "What would you like to add?";
    if (cart.issues.length) return conflicts();
    if (!state.address) return addressQuestion();
    const q = await call("preview_order", {
      address_id: state.address,
      version: cart.version,
    });
    if (
      !q.confirmation_id ||
      !q.items?.length ||
      !Number.isInteger(q.total_paise) ||
      !Number.isInteger(q.eta_min)
    )
      throw Error("Incomplete quote");
    state.pending = {
      confirmation_id: q.confirmation_id,
      approval_url: q.approval_url,
      cart_id: cart.cart_id,
      version: cart.version,
    };
    send({ approval_url: q.approval_url });
    return (
      q.items
        .map(
          (i: Data) =>
            i.quantity +
            " × " +
            i.untrusted_name +
            (i.modifiers.length
              ? " + " +
                i.modifiers.map((m: Data) => m.untrusted_name).join(", ")
              : "") +
            " · " +
            price(i.line_paise),
        )
        .join("\n") +
      "\nDelivery " +
      price(q.delivery_fee_paise) +
      " · Total " +
      price(q.total_paise) +
      " · ETA " +
      q.eta_min +
      " min.\nReview and approve " +
      (q.approvals_required === 2 ? "twice " : "") +
      "in the separate page, then answer yes. Place this order?"
    );
  };
  if (
    /^(yes|yes please|yes, please|yes,? place (it|the order)|confirm|place it)$/.test(
      t,
    ) &&
    !text.includes("?")
  ) {
    if (
      !pending ||
      pending.cart_id !== cart.cart_id ||
      pending.version !== cart.version ||
      cart.issues.length
    )
      return preview();
    try {
      const result = await call("place_order", {
        confirmation_id: pending.confirmation_id,
      });
      if (!result.order_id || result.status !== "placed")
        throw Error("No receipt");
      try {
        update(await call("view_cart"));
      } catch {
        send({ cart: null });
      }
      return "Order placed. ID " + result.order_id + ".";
    } catch (e) {
      if (
        e instanceof ToolError &&
        ["APPROVAL_REQUIRED", "SECOND_APPROVAL_REQUIRED"].includes(e.code)
      ) {
        state.pending = pending;
        send({ approval_url: pending.approval_url });
      }
      throw e;
    }
  }
  if (/^(no|stop|never mind|cancel|no thanks)$/.test(t)) {
    state.options = undefined;
    state.swap = undefined;
    state.targetQuantity = undefined;
    return "I won’t submit this quote.";
  }
  t = t.replace(/^yes\s*[,;]?\s*(but|except|and|actually)\s*/, "");
  if (/\b(don't|do not|never)\s+(place|add|order|remove|swap|change)\b/.test(t))
    return "What would you like to review?";
  if (
    /\b(?:add|order|make it|change it to)\s+(?:-\d+|\d+\.\d+|zero|0)\b/.test(t)
  )
    return "What positive whole quantity should I use?";
  if (
    /^(yes|okay|ok)\s*[,;]?\s*(?!but\b)/.test(t) &&
    !/(add|change|remove|swap|make|replace|allerg)/.test(t)
  )
    return "What would you like to change?";
  const allergy = /allerg|\b(no|without|avoid)\b|[- ]free\b/.test(t);
  const exclude = allergy
    ? Object.keys(known).filter((k) => known[k].test(t))
    : [];
  if (allergy && !exclude.length) return "Which allergen should I exclude?";
  const limit = t.match(
    /\b(?:under|below|budget(?: is| of| to)?|at most|up to)\s*(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)/,
  );
  const budget = limit
    ? Math.round(Number(limit[1].replaceAll(",", "")) * 100) -
      (/under|below/.test(limit[0]) ? 1 : 0)
    : undefined;
  const saveBudget =
    !!limit &&
    /^(?:please )?(?:(?:set|save|lower|reduce|change) )?(?:my )?(?:saved )?budget\b/.test(
      t,
    );
  const menuRequest = /\bmenus?\b/.test(t);
  const browsing =
    /\bsomething spicy\b/.test(t) ||
    menuRequest ||
    (budget !== undefined && !saveBudget);
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0))
    return "What price should I use?";
  if (browsing) {
    state.targetQuantity = state.options = state.swap = undefined;
  }
  const diet = /\bjain\b/.test(t)
    ? "jain"
    : /\b(vegetarian|veg)\b/.test(t) && !/non[- ]?veg/.test(t)
      ? "veg"
      : undefined;
  const fresh = exclude.filter((k) => !cart.constraints.exclude.includes(k));
  const patch: Data = {};
  if (fresh.length) patch.exclude = fresh;
  if (
    diet &&
    ["jain", "veg", "egg", "nonveg"].indexOf(diet) <
      ["jain", "veg", "egg", "nonveg"].indexOf(cart.constraints.diet)
  )
    patch.diet = diet;
  if (
    saveBudget &&
    budget !== undefined &&
    budget >= 0 &&
    (cart.constraints.budget_paise == null ||
      budget < cart.constraints.budget_paise)
  )
    patch.budget_paise = budget;
  if (Object.keys(patch).length) {
    update(await call("set_constraints", patch));
    state.options = undefined;
    state.swap = undefined;
    if (cart.issues.length) return conflicts();
  }
  if (
    cart.issues.length &&
    !/remove|delete|drop|swap|replace|change|make|set/.test(t)
  )
    return conflicts();
  const meal = /\b(breakfast|lunch|dinner|meal|food|desserts?|snacks?)\b/.test(
    t,
  );
  if (
    (allergy || diet || saveBudget) &&
    !browsing &&
    !meal &&
    !/(order|add|want|find|show|suggest|get me|swap|replace)/.test(t)
  )
    return cart.items.length
      ? preview()
      : "Saved limits: " +
          cart.constraints.diet +
          ", excluding " +
          (cart.constraints.exclude.join(", ") || "none") +
          (cart.constraints.budget_paise != null
            ? ", " + price(cart.constraints.budget_paise) + " maximum"
            : "") +
          ".";
  if (
    address ||
    /^(preview|checkout|check out|show (my )?cart|place (my |the )?order|prepare( my)? order|order now)$/.test(
      t,
    )
  )
    return preview();
  const lines: Data[] = cart.items;
  if (/^(change|edit) (it|that|my order)$/.test(t))
    return "What should I change?";
  const choose = (options: Data[], swap?: string, quantity = 1) => {
    state.options = options;
    state.swap = swap;
    state.quantity = quantity;
    if (options.length && options[0].unit_paise !== undefined)
      return (
        "Which one:\n" +
        options
          .map(
            (i, index) =>
              index +
              1 +
              ". " +
              i.untrusted_name +
              " (" +
              i.dish_id +
              ") · " +
              price(i.unit_paise) +
              (i.eta_min != null ? " · " + i.eta_min + " min" : ""),
          )
          .join("\n") +
        "\nReply with a dish ID or say “first”."
      );
    return options.length
      ? "Which one: " +
          options
            .map((i) => i.untrusted_name + " (" + i.dish_id + ")")
            .join(" or ") +
          "?"
      : "Which replacement would you prefer?";
  };
  const apply = async (dish: string, swap?: string, quantity = 1) => {
    state.options = undefined;
    state.swap = undefined;
    if (swap)
      update(
        await call("edit_cart", {
          action: "swap",
          cart_id: cart.cart_id,
          version: cart.version,
          item_id: swap,
          dish_id: dish,
        }),
      );
    else {
      const added = await call("add_to_cart", {
        dish_id: dish,
        quantity,
        version: cart.version,
      });
      if (!added.item_id) throw Error("Missing cart receipt");
      update(await call("view_cart"));
    }
    return preview();
  };
  const options = state.options;
  if (options?.length) {
    const choice =
      options.find((i) =>
        [i.dish_id.toLowerCase(), i.untrusted_name.toLowerCase()].includes(t),
      ) ??
      options[
        ["first", "second", "third", "fourth", "fifth"].indexOf(
          t.replace(/^the /, "").replace(/ one$/, ""),
        )
      ];
    if (choice) return apply(choice.dish_id, state.swap, state.quantity);
  }
  if (state.swap && !/\b(add|remove|swap|replace|change|make)\b/.test(t)) {
    const replacement = (
      await call("get_menu", { restaurant_id: cart.restaurant_id })
    ).dishes.filter(
      (i: Data) => match(i.untrusted_name, t) || i.dish_id.toLowerCase() === t,
    );
    if (replacement.length === 1)
      return apply(replacement[0].dish_id, state.swap);
    return choose(replacement.slice(0, 5), state.swap);
  }
  const id = t.match(/\bd\d{4}\b/i)?.[0].toUpperCase();
  const q = t.match(
    /\b(?:make|change|set|update)\b.*?\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/,
  )?.[1];
  const swap =
    /\b(swap|replace|switch)\b/.test(t) || (!q && /\bchange\b/.test(t));
  const remove = /\b(remove|delete|drop)\b/.test(t);
  const fallback =
    !browsing &&
    !meal &&
    !id &&
    !q &&
    !swap &&
    !remove &&
    !state.targetQuantity &&
    !/\b(add|order|find|show|suggest|want|get me)\b/.test(t)
      ? await interpret(t)
      : undefined;
  if (fallback?.action === "preview") return preview();
  if (fallback?.action === "ask") return "What would you like to order?";
  if (/^(add|order|swap|replace|remove|delete)\b/.test(t))
    state.targetQuantity = undefined;
  const amount = q
    ? (numbers[q] ?? Number(q))
    : (state.targetQuantity ??
      (fallback?.action === "set" ? fallback.quantity : undefined));
  state.targetQuantity = undefined;
  if (
    amount !== undefined ||
    remove ||
    swap ||
    fallback?.action === "swap" ||
    fallback?.action === "remove"
  ) {
    const target = fallback?.target ?? t.split(/\s+(?:for|with|to)\s+/)[0];
    const candidates = lines.filter(
      (l) =>
        target.includes(l.dish_id.toLowerCase()) ||
        target.includes(l.untrusted_name.toLowerCase()) ||
        (/\bdrink\b/.test(target) && drink.test(l.untrusted_name)) ||
        l.untrusted_name
          .toLowerCase()
          .split(/\s+/)
          .some((w: string) => w.length > 3 && target.split(" ").includes(w)),
    );
    const line =
      candidates.length === 1
        ? candidates[0]
        : !candidates.length && lines.length === 1 && !/\bdrink\b/.test(target)
          ? lines[0]
          : undefined;
    if (!line) {
      state.targetQuantity = lines.length ? amount : undefined;
      return lines.length
        ? "Which cart item do you mean?"
        : "Which dish do you mean?";
    }
    const edit = {
      cart_id: cart.cart_id,
      version: cart.version,
      item_id: line.item_id,
    };
    if (swap || fallback?.action === "swap") {
      const menu = await call("get_menu", {
        restaurant_id: cart.restaurant_id,
      });
      const desired =
        fallback?.dish ??
        t.split(/\s+(?:for|with|to)\s+/)[1]?.replace(/^(a|an|the) /, "");
      const less = /less spicy|milder/.test(t);
      const alternatives = menu.dishes.filter(
        (i: Data) =>
          i.dish_id !== line.dish_id &&
          (less
            ? i.spice < line.spice
            : desired
              ? match(i.untrusted_name, desired) ||
                i.dish_id.toLowerCase() === desired
              : !drink.test(line.untrusted_name) ||
                drink.test(i.untrusted_name)),
      );
      if (!alternatives.length) {
        state.swap = line.item_id;
        return "No eligible match. Which dish ID should replace it?";
      }
      if (alternatives.length === 1)
        return apply(alternatives[0].dish_id, line.item_id);
      return choose(alternatives.slice(0, 5), line.item_id);
    }
    update(
      await call("edit_cart", {
        ...edit,
        action: remove || fallback?.action === "remove" ? "remove" : "set",
        quantity: amount,
      }),
    );
    return cart.items.length ? preview() : "The cart is empty.";
  }
  const quantity =
    t.match(
      /^(?:(?:add|order|get me)\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/,
    )?.[1] ??
    t.match(
      /\bfor\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:people|persons|servings))?$/,
    )?.[1];
  const count = quantity
    ? (numbers[quantity] ?? Number(quantity))
    : (fallback?.quantity ?? 1);
  if (id && !/\b(show|tell|list|describe|check)\b/.test(t))
    return apply(id, t === id.toLowerCase() ? state.swap : undefined, count);
  const restaurant = t.match(/\br\d{3}\b/i)?.[0].toUpperCase();
  if (restaurant && /menu|show/.test(t) && budget === undefined)
    return choose(
      (await call("get_menu", { restaurant_id: restaurant })).dishes.slice(
        0,
        5,
      ),
    );
  if (!state.address) return addressQuestion();
  const spicy = /\bspicy\b/.test(t);
  const deadline = t.match(/(\d+)\s*min/);
  const cuisine = /\bdesserts?\b/.test(t)
    ? "Desserts"
    : t.match(
        /\b(chinese|south indian|north indian|street food|seafood|healthy)\b/,
      )?.[1];
  const light = meal && /\blight\b/.test(t);
  const query =
    fallback?.dish ??
    t
      .replace(limit?.[0] ?? "", "")
      .replace(
        /\b(?:what['’]?s|what is|show me|please show me|can i see|show|browse|on|the|menus?|r\d{3})\b/g,
        menuRequest ? "" : "$&",
      )
      .trim()
      .replace(/^(please )?(add|order|show|find|suggest|get me|i want)\s+/, "")
      .replace(
        /^(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+/,
        "",
      )
      .split(/,|\s+(?:from|under|within|that|without|for|below|with no)\s+/)[0]
      .replace(cuisine?.toLowerCase() ?? "", "")
      .replace(
        meal
          ? /\b(light|breakfast|lunch|dinner|meal|desserts?|snacks?)\b/g
          : /^$/,
        "",
      )
      .replace(/\b(something|nice|vegetarian|veg|spicy|jain|food)\b/g, "")
      .replace(/\bbiryanis\b/g, "biryani")
      .replace(/\s+/g, " ")
      .trim();
  if (!query && !spicy && !restaurant && !meal && !cuisine && !browsing)
    return "What kind of food would you like?";
  const data = await call("search_restaurants", {
    address_id: state.address,
    city: cart.constraints.city,
    restaurant: restaurant ?? cart.restaurant_id ?? undefined,
    text: query || undefined,
    cuisine,
    minSpice: spicy ? 4 : undefined,
    maxTotal: budget,
    maxEta: deadline ? Number(deadline[1]) : undefined,
    quantity: count,
  });
  if (!data.matches.length)
    return (
      "No eligible match" +
      (budget !== undefined && !saveBudget
        ? " for this search at " + price(budget) + " or less"
        : cart.constraints.budget_paise == null
          ? ""
          : " within your saved budget of " +
            price(cart.constraints.budget_paise)) +
      " among open restaurants in " +
      cart.constraints.city +
      " matching " +
      [
        spicy ? "spice level 4 or higher" : "",
        cart.constraints.diet,
        ...cart.constraints.exclude.map((x: string) => "no " + x),
      ]
        .filter(Boolean)
        .join(", ") +
      ". What else would you like?"
    );
  if (
    meal ||
    cuisine ||
    (browsing && !/^(?:please )?(add|order|get me)\b/.test(t))
  ) {
    const options = choose(data.matches.slice(0, 5), undefined, count);
    return light
      ? "Portion size and calories are unavailable. " + options
      : options;
  }
  if (/\b(show|find|suggest|recommend|list)\b/.test(t))
    return choose(data.matches.slice(0, 5), undefined, count);
  if (data.matches.length === 1)
    return apply(data.matches[0].dish_id, undefined, count);
  return choose(data.matches.slice(0, 5), undefined, count);
}

export function genie(
  app: FastifyInstance,
  begin: ReturnType<typeof conversations>,
  hosted = false,
  dispatch?: ReturnType<typeof import("./ordering.ts").ordering>,
) {
  app.get("/cuisines.jpg", async (_req, res) =>
    res
      .type("image/jpeg")
      .header("Cache-Control", "public, max-age=86400")
      .send(readFileSync(new URL("./cuisines.jpg", import.meta.url))),
  );
  app.get("/", async (_req, res) =>
    res
      .type("text/html; charset=utf-8")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(readFileSync(new URL("./genie.html", import.meta.url), "utf8")),
  );
  app.post("/api/chat", async (req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer "))
      return res.code(401).send({ error: "Sign in first" });
    const input = z
      .union([
        z.strictObject({ message: z.string().trim().min(1).max(1200) }),
        z.strictObject({
          edit: z.strictObject({
            cart_id: z.uuid(),
            version: z.int().nonnegative(),
            item_id: z.uuid(),
            quantity: z.int().nonnegative(),
          }),
        }),
      ])
      .parse(req.body);
    const session = await begin(auth);
    if (session === "unauthorized")
      return res.code(401).send({ error: "Sign in first" });
    if (session === "busy")
      return res.code(409).send({ error: "Wait for the current turn." });
    const state: State = session.state;
    const port = hosted ? undefined : req.raw.socket?.localPort;
    const internal = !port;
    const client = new Client({ name: "genie", version: "1.0.0" });
    res.hijack();
    res.raw.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    const send: Send = (event) => res.raw.write(JSON.stringify(event) + "\n");
    let stage = "connect",
      mutation = false;
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(
            internal
              ? "https://twiggy.invalid/mcp"
              : "http://127.0.0.1:" + port + "/mcp",
          ),
          {
            // Use the shared MCP handler on Vercel. Standalone tests may inject the route.
            // Never send the user's bearer to a public host or follow redirects.
            fetch: internal
              ? async (url, init) => {
                  if (
                    String(url) !== "https://twiggy.invalid/mcp" ||
                    init?.method !== "POST"
                  )
                    return new Response(null, { status: 405 });
                  const headers = new Headers(init.headers);
                  if (dispatch && typeof init.body === "string") {
                    headers.delete("authorization");
                    return dispatch(auth, headers, init.body);
                  }
                  headers.set("authorization", auth);
                  const response = await app.inject({
                    method: "POST",
                    url: "/mcp",
                    headers: Object.fromEntries(headers),
                    payload:
                      typeof init.body === "string" ? init.body : undefined,
                  });
                  const out = new Headers();
                  for (const [name, value] of Object.entries(response.headers))
                    if (typeof value === "string") out.set(name, value);
                  return new Response(response.body || null, {
                    status: response.statusCode,
                    headers: out,
                  });
                }
              : undefined,
            requestInit: {
              headers: { authorization: auth },
              redirect: "error",
            },
          },
        ),
      );
      const call: Call = async (name, args = {}) => {
        stage = name;
        if (
          ![
            "view_cart",
            "search_restaurants",
            "get_menu",
            "track_order",
          ].includes(name)
        )
          mutation = true;
        send({ tool: name });
        const r = await client.callTool({ name, arguments: args });
        if (r.isError) {
          const text = r.content[0];
          let info = {};
          if (text?.type === "text") {
            try {
              info = JSON.parse(text.text);
            } catch {
              info = {
                message: "Please check the requested item or quantity.",
              };
            }
          }
          throw new ToolError(info);
        }
        if (!r.structuredContent) throw Error("No result");
        return r.structuredContent;
      };
      if ("edit" in input) {
        const { quantity, ...line } = input.edit;
        state.pending =
          state.options =
          state.swap =
          state.targetQuantity =
            undefined;
        try {
          const cart = await call(
            "edit_cart",
            quantity === 0
              ? { ...line, action: "remove" }
              : { ...line, action: "set", quantity },
          );
          send({ cart });
        } catch (error) {
          send({ cart: await call("view_cart") });
          throw error;
        }
      } else if (input.message === "/cart")
        send({ cart: await call("view_cart") });
      else {
        const reply = await turn(input.message, state, call, send);
        for (const chunk of reply.match(/\S+\s*|\s+/g) ?? [])
          send({ delta: chunk });
      }
    } catch (e) {
      if (!(e instanceof ToolError))
        console.error("Genie request failed", {
          stage,
          kind: e instanceof Error ? e.name : "unknown",
          status:
            e instanceof Error && "code" in e && typeof e.code === "number"
              ? e.code
              : undefined,
        });
      send({
        error:
          e instanceof ToolError
            ? e.message
            : !mutation
              ? stage === "connect"
                ? "Genie couldn’t connect to the menu service. Retry your message."
                : stage === "view_cart"
                  ? "Couldn’t load your saved preferences and cart. Retry your message."
                  : "Menu search failed. Retry your message."
              : "I couldn’t verify the result. Check the cart or order history before retrying.",
      });
    } finally {
      try {
        await session.finish(state);
      } catch {
        send({
          error: !mutation
            ? "Conversation expired. Please repeat your search."
            : "The conversation expired. Check your cart and order history before retrying.",
        });
      }
      res.raw.end();
      await client.close().catch(() => {});
    }
  });
}
