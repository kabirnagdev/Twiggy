import type { Pool, PoolClient } from "pg";
import { createHash } from "node:crypto";
import { eta, openAt, total } from "./catalog.ts";

import {
  Refusal,
  addInput,
  checkBudget,
  checkCartQuantity,
  requireFood,
  requireOpen,
  requireProfile,
  untrusted,
} from "./guardrails.ts";
export async function atomic<T>(db: Pool, fn: (tx: PoolClient) => Promise<T>) {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    const result = await fn(tx);
    await tx.query("COMMIT");
    return result;
  } catch (e) {
    await tx.query("ROLLBACK");
    throw e;
  } finally {
    tx.release();
  }
}

async function validateCart(
  tx: PoolClient,
  user: string,
  clock: () => Date,
  issues?: { item_id: string | null; code: string }[],
) {
  function check(id: string | null, fn: () => void) {
    try {
      fn();
    } catch (e) {
      if (!issues || !(e instanceof Refusal)) throw e;
      issues.push({ item_id: id, code: e.code });
    }
  }
  const head = (
    await tx.query(
      `SELECT c.id,c.version,c.restaurant_id,r.is_open,r.timezone,r.delivery_fee,r.name,r.lat origin_lat,r.lng origin_lng,r.xmin::text restaurant_rev FROM carts c JOIN restaurants r ON r.id=c.restaurant_id
 WHERE c.user_id=$1 FOR UPDATE OF c FOR SHARE OF r`,
      [user],
    )
  ).rows[0];
  if (!head)
    throw new Refusal(
      "EMPTY_CART",
      "Cart is empty.",
      "Add a dish before checkout.",
    );

  const hours = await tx.query(
    "SELECT *,xmin::text rev FROM opening_hours WHERE restaurant_id=$1 ORDER BY weekday,opens FOR SHARE",
    [head.restaurant_id],
  );
  const profile = (
    await tx.query(
      "SELECT xmin::text rev,city,diet_tag,to_jsonb(allergies) allergies,budget FROM profiles WHERE user_id=$1 FOR SHARE",
      [user],
    )
  ).rows[0];
  requireProfile(profile);
  const food = await tx.query(
    `SELECT i.id,i.quantity,d.id dish,d.spice_level,d.sesame_verified,d.name,d.xmin::text rev,d.prep_minutes,d.price,d.available,d.diet_tag diet,d.jain_friendly='yes' jain,
 CASE WHEN d.allergen_state='known' THEN to_jsonb(d.allergens::allergen[]||d.may_contain::allergen[]) END allergens
 FROM cart_items i JOIN dishes d ON d.id=i.dish_id WHERE i.user_id=$1 ORDER BY i.id FOR SHARE OF d`,
    [user],
  );
  const mods = await tx.query(
    `SELECT c.item_id,m.id,m.xmin::text rev,m.name,m.sesame_verified,m.extra_price,m.available,m.diet_tag diet,m.jain_friendly='yes' jain,
 to_jsonb(m.added_allergens) allergens FROM cart_modifiers c JOIN modifiers m ON m.id=c.modifier_id AND m.dish_id=c.dish_id
 WHERE c.user_id=$1 ORDER BY c.item_id,m.id FOR SHARE OF m`,
    [user],
  );
  const at = clock();
  check(null, () =>
    requireOpen(head.is_open && openAt(hours.rows, head.timezone, at)),
  );
  if (!food.rows.length)
    throw new Refusal(
      "EMPTY_CART",
      "Cart is empty.",
      "Add a dish before checkout.",
    );
  const lines = food.rows.map((d) => {
    const modifiers: {
      id: string;
      name: string;
      extra_price: string;
      allergens: string[];
      available: boolean;
      diet: string;
      jain: boolean;
    }[] = mods.rows.filter((m) => m.item_id === d.id);
    check(d.id, () =>
      requireFood(
        {
          available: d.available,
          sesame_verified: d.sesame_verified,
          allergens: d.allergens,
          diet: d.diet,
          jain: d.jain,
        },
        profile,
        { dish_id: d.dish },
      ),
    );
    for (const m of modifiers)
      check(d.id, () =>
        requireFood(m, profile, { dish_id: d.dish, modifier_id: m.id }),
      );
    return {
      item_id: d.id,
      spice: d.spice_level,
      rev: d.rev,
      diet: d.diet,
      jain: d.jain,
      dish: d.dish,
      prep_minutes: d.prep_minutes,
      untrusted_name: untrusted(d.name),
      quantity: d.quantity,
      allergens: d.allergens,
      base: d.price,
      price:
        Number(d.price) +
        modifiers.reduce((n, m) => n + Number(m.extra_price), 0),
      modifiers: modifiers.map(({ name, ...m }) => ({
        ...m,
        untrusted_name: untrusted(name),
      })),
    };
  });
  check(null, () => checkCartQuantity(lines));
  const amount = total(lines, Number(head.delivery_fee));
  check(null, () => checkBudget(amount, Number(head.delivery_fee), profile));
  return { head, lines, hours, profile, amount, at };
}
async function snapshot(
  tx: PoolClient,
  user: string,
  address: string,
  clock: () => Date,
) {
  const dest = (
    await tx.query(
      "SELECT address,lat,lng,xmin::text address_rev FROM addresses WHERE user_id=$1 AND id=$2 FOR SHARE",
      [user, address],
    )
  ).rows[0];
  if (!dest)
    throw new Refusal(
      "ADDRESS_NOT_FOUND",
      "Saved address unavailable.",
      "Select a saved address from your account.",
    );
  const cart = await validateCart(tx, user, clock);
  const { lines, hours, profile, amount, at } = cart;
  const head = { ...cart.head, ...dest };
  const minutes = eta(
    Math.max(...lines.map((l) => Number(l.prep_minutes))),
    { lat: Number(head.origin_lat), lng: Number(head.origin_lng) },
    { lat: Number(head.lat), lng: Number(head.lng) },
  );
  const hash = createHash("sha256")
    .update(
      JSON.stringify(
        [user, address, head, lines, hours.rows, profile, amount, minutes],
        (key, value) =>
          key === "name" || key === "untrusted_name" ? undefined : value,
      ),
    )
    .digest("hex");
  return {
    hash,
    minutes,
    profile,
    head,
    lines,
    amount,
    at,
    address: JSON.stringify([head.address, head.lat, head.lng]),
  };
}

async function view(tx: PoolClient, user: string, clock: () => Date) {
  const cart = (
    await tx.query(
      "SELECT id,restaurant_id,version FROM carts WHERE user_id=$1 FOR UPDATE",
      [user],
    )
  ).rows[0];
  const p = (
    await tx.query(
      "SELECT city,diet_tag,to_jsonb(allergies) allergies,budget FROM profiles WHERE user_id=$1 FOR SHARE",
      [user],
    )
  ).rows[0];
  requireProfile(p);
  const addresses = (
    await tx.query(
      "SELECT id::text address_id,address label FROM addresses WHERE user_id=$1 ORDER BY id",
      [user],
    )
  ).rows;
  const issues: { item_id: string | null; code: string }[] = [];
  const hasLines =
    cart &&
    (
      await tx.query("SELECT 1 FROM cart_items WHERE user_id=$1 LIMIT 1", [
        user,
      ])
    ).rows.length;
  const validated = hasLines
    ? await validateCart(tx, user, clock, issues)
    : null;
  return {
    cart_id: cart?.id ?? null,
    restaurant_id: cart?.restaurant_id ?? null,
    version: Number(cart?.version ?? 0),
    addresses,
    constraints: {
      city: (p as { city?: string }).city,
      diet: p.diet_tag,
      exclude: p.allergies,
      budget_paise: p.budget === null ? null : Number(p.budget),
    },
    items:
      validated?.lines.map((l) => ({
        item_id: l.item_id,
        dish_id: l.dish,
        quantity: l.quantity,
        untrusted_name: l.untrusted_name,
        unit_paise: l.price,
        spice: l.spice,
        modifiers: l.modifiers.map((m) => m.untrusted_name),
      })) ?? [],
    issues,
    subtotal_paise: validated
      ? validated.amount - Number(validated.head.delivery_fee)
      : 0,
    delivery_fee_paise: Number(validated?.head.delivery_fee ?? 0),
    total_paise: validated?.amount ?? 0,
  };
}
export function checkout(db: Pool, user: string, clock: () => Date) {
  const transition = async (id: string, status: string) => {
    const r = await db.query(
      `INSERT INTO order_history(user_id,order_id,status,changed_at)
 SELECT user_id,id,$3::order_state,$4 FROM orders WHERE user_id=$1 AND id=$2 FOR UPDATE RETURNING order_id`,
      [user, id, status, clock()],
    );
    return r.rows[0];
  };
  return {
    transition,
    viewCart: () => atomic(db, (tx) => view(tx, user, clock)),
    tighten: (args: {
      exclude?: string[];
      budget_paise?: number;
      diet?: string;
    }) =>
      atomic(db, async (tx) => {
        await tx.query("SELECT id FROM carts WHERE user_id=$1 FOR UPDATE", [
          user,
        ]);
        const p = (
          await tx.query(
            "SELECT diet_tag,to_jsonb(allergies) allergies,budget FROM profiles WHERE user_id=$1 FOR UPDATE",
            [user],
          )
        ).rows[0];
        requireProfile(p);
        const rank = ["vegan", "jain", "veg", "egg", "nonveg"];
        const diet = args.diet ?? p.diet_tag;
        if (
          !rank.includes(diet) ||
          rank.indexOf(diet) > rank.indexOf(p.diet_tag) ||
          (args.budget_paise !== undefined &&
            p.budget !== null &&
            args.budget_paise > Number(p.budget))
        )
          throw new Refusal(
            "RELAXATION_REQUIRES_USER",
            "Saved limits cannot be relaxed in chat.",
            "Keep the stricter preference.",
          );
        const allergies = [
          ...new Set([...p.allergies, ...(args.exclude ?? [])]),
        ];
        await tx.query(
          "UPDATE profiles SET diet_tag=$2,allergies=ARRAY(SELECT jsonb_array_elements_text($3::jsonb)::allergen),budget=coalesce($4::bigint,budget) WHERE user_id=$1",
          [user, diet, JSON.stringify(allergies), args.budget_paise ?? null],
        );
        return view(tx, user, clock);
      }),
    edit: (args: {
      cart_id: string;
      version: number;
      item_id: string;
      action: string;
      dish_id?: string;
      quantity?: number;
    }) =>
      atomic(db, async (tx) => {
        const cart = (
          await tx.query(
            "SELECT restaurant_id FROM carts WHERE user_id=$1 AND id=$2 AND version=$3 FOR UPDATE",
            [user, args.cart_id, args.version],
          )
        ).rows[0];
        if (!cart)
          throw new Refusal(
            "CART_CHANGED",
            "Cart changed.",
            "Check the latest cart.",
          );
        const line = (
          await tx.query(
            "SELECT quantity FROM cart_items WHERE user_id=$1 AND id=$2",
            [user, args.item_id],
          )
        ).rows[0];
        if (!line)
          throw new Refusal(
            "ITEM_NOT_FOUND",
            "Item unavailable.",
            "Refresh the cart.",
          );
        if (
          args.action === "set" &&
          Number.isInteger(args.quantity) &&
          Number(args.quantity) > 0
        ) {
          await tx.query(
            "UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND id=$2",
            [user, args.item_id, args.quantity],
          );
        } else if (args.action === "swap" || args.action === "remove") {
          await tx.query("DELETE FROM cart_items WHERE user_id=$1 AND id=$2", [
            user,
            args.item_id,
          ]);
          if (args.action === "swap") {
            const added = await tx.query(
              "INSERT INTO cart_items(user_id,restaurant_id,dish_id,quantity) SELECT $1,restaurant_id,id,$4 FROM dishes WHERE restaurant_id=$2 AND id=$3 RETURNING id",
              [user, cart.restaurant_id, args.dish_id, line.quantity],
            );
            if (!added.rows.length)
              throw new Refusal(
                "DISH_NOT_FOUND",
                "Replacement unavailable.",
                "Choose a dish from this restaurant.",
              );
          }
        } else
          throw new Refusal(
            "INVALID_INPUT",
            "Invalid edit.",
            "Specify the item and change.",
          );
        if (args.action !== "remove") await validateCart(tx, user, clock);
        else
          await tx.query(
            "DELETE FROM carts WHERE user_id=$1 AND NOT EXISTS (SELECT FROM cart_items WHERE user_id=$1)",
            [user],
          );
        return view(tx, user, clock);
      }),
    addToCart: async (input: unknown) => {
      const parsed = addInput.safeParse(input);
      if (
        !parsed.success &&
        parsed.error.issues.some((issue) => issue.path[0] === "quantity")
      )
        throw new Refusal(
          "INVALID_INPUT",
          "Invalid quantity.",
          "Choose a positive whole quantity within the cart limit.",
        );
      if (!parsed.success)
        throw new Refusal(
          "INVALID_INPUT",
          "Invalid cart fields or attempted override.",
          "Supply only dish_id, quantity, modifier_ids and optional version.",
        );
      const { dish_id, quantity, modifier_ids, version } = parsed.data;
      return atomic(db, async (tx) => {
        const dish = (
          await tx.query("SELECT restaurant_id FROM dishes WHERE id=$1", [
            dish_id,
          ])
        ).rows[0];
        if (!dish)
          throw new Refusal(
            "DISH_NOT_FOUND",
            "Dish unavailable.",
            "Refresh the menu and choose a listed dish.",
          );
        const created = await tx.query(
          "INSERT INTO carts(user_id,restaurant_id) VALUES($1,$2) ON CONFLICT(user_id) DO NOTHING RETURNING id",
          [user, dish.restaurant_id],
        );
        const cart = (
          await tx.query(
            "SELECT restaurant_id,version FROM carts WHERE user_id=$1 FOR UPDATE",
            [user],
          )
        ).rows[0];
        if (
          version !== undefined &&
          version !== (created.rows.length ? 0 : Number(cart.version))
        )
          throw new Refusal(
            "CART_CHANGED",
            "Cart changed.",
            "Reload the cart before editing.",
          );
        if (cart.restaurant_id !== dish.restaurant_id)
          throw new Refusal(
            "RESTAURANT_CONFLICT",
            "The cart belongs to another restaurant.",
            "Ask the user before clearing the existing cart.",
          );
        const item = (
          await tx.query(
            "INSERT INTO cart_items(user_id,restaurant_id,dish_id,quantity) VALUES($1,$2,$3,$4) RETURNING id",
            [user, dish.restaurant_id, dish_id, quantity],
          )
        ).rows[0];
        if (modifier_ids.length) {
          const added = await tx.query(
            "INSERT INTO cart_modifiers(user_id,item_id,dish_id,modifier_id) SELECT $1,$2,dish_id,id FROM modifiers WHERE dish_id=$3 AND id=ANY($4::uuid[]) RETURNING modifier_id",
            [user, item.id, dish_id, modifier_ids],
          );
          if (added.rows.length !== modifier_ids.length)
            throw new Refusal(
              "MODIFIER_INVALID",
              "Invalid or duplicate modifier.",
              "Use distinct modifier IDs from this dish.",
            );
        }
        const checked = await validateCart(tx, user, clock);
        return {
          item_id: item.id,
          cart_id: checked.head.id,
          version: Number(checked.head.version),
          total_paise: checked.amount,
          delivery_fee_paise: Number(checked.head.delivery_fee),
        };
      });
    },
    changeItem: (id: string, quantity?: number) =>
      atomic(db, async (tx) => {
        await tx.query("SELECT id FROM carts WHERE user_id=$1 FOR UPDATE", [
          user,
        ]);
        if (
          quantity !== undefined &&
          (!Number.isInteger(quantity) ||
            quantity <= 0 ||
            quantity > 2147483647)
        )
          throw new Refusal(
            "INVALID_INPUT",
            "Invalid quantity.",
            "Use a positive integer.",
          );
        const item = (
          await tx.query(
            quantity === undefined
              ? "DELETE FROM cart_items WHERE user_id=$1 AND id=$2 RETURNING id"
              : "UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND id=$2 RETURNING id",
            quantity === undefined ? [user, id] : [user, id, quantity],
          )
        ).rows[0];
        if (item && quantity !== undefined) await validateCart(tx, user, clock);
        return item;
      }),
    cancel: (id: string) => transition(id, "cancelled"),
    quote: (address: string, version?: number) =>
      atomic(db, async (tx) => {
        const s = await snapshot(tx, user, address, clock);
        if (version !== undefined && Number(s.head.version) !== version)
          throw new Refusal(
            "CART_CHANGED",
            "Cart changed",
            "Reload your cart and prepare again.",
          );
        const expires = new Date(s.at.getTime() + 600000);
        const q = await tx.query(
          `INSERT INTO checkout_quotes(user_id,cart_id,cart_version,restaurant_id,address_id,address_snapshot,total,expires_at,line_snapshot,snapshot_hash)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
          [
            user,
            s.head.id,
            s.head.version,
            s.head.restaurant_id,
            address,
            s.address,
            s.amount,
            expires,
            JSON.stringify(s.lines),
            s.hash,
          ],
        );
        return { id: q.rows[0].id, total: s.amount, ...summary(s, expires) };
      }),
    review: (id: string) =>
      atomic(db, async (tx) => {
        const { q, s } = await checked(tx, user, id, clock);
        return {
          ...summary(s, q.expires_at),
          address: s.head.address,
          hash: s.hash,
          stage: q.reconfirmed_at ? 2 : q.confirmed_at ? 1 : 0,
        };
      }),
    // Private trusted-client operation. Never register this as an MCP tool.
    confirm: (id: string, expected?: { stage: number; hash: string }) =>
      atomic(db, async (tx) => {
        const { q, s } = await checked(tx, user, id, clock);
        const stage = q.reconfirmed_at ? 2 : q.confirmed_at ? 1 : 0;
        if (
          stage >= approvals(s.amount) ||
          (expected && (stage !== expected.stage || s.hash !== expected.hash))
        )
          throw new Refusal(
            "APPROVAL_UNAVAILABLE",
            "Confirmation unavailable",
            "Reopen the approval page to check its state.",
          );
        await tx.query(
          `UPDATE checkout_quotes SET ${stage === 0 ? "confirmed_at" : "reconfirmed_at"}=$3 WHERE user_id=$1 AND id=$2`,
          [user, id, s.at],
        );
        return { id, remaining: approvals(s.amount) - stage - 1 };
      }),
    place: (id: string, rejectReplay = false) =>
      atomic(db, async (tx) => {
        const q = await lock(tx, user, id);
        const existing = (
          await tx.query(
            "SELECT id FROM orders WHERE user_id=$1 AND quote_id=$2",
            [user, id],
          )
        ).rows[0];
        if (existing) {
          if (rejectReplay)
            throw new Refusal(
              "ALREADY_PLACED",
              "Confirmation consumed",
              "Check your order history. Do not submit another order.",
            );
          return existing;
        }
        const { s } = await checked(tx, user, id, clock, q);
        if (!q.confirmed_at)
          throw new Refusal(
            "APPROVAL_REQUIRED",
            "Confirmation required",
            "Open the approval URL in your own browser. Review and approve before retrying.",
          );
        if (approvals(s.amount) === 2 && !q.reconfirmed_at)
          throw new Refusal(
            "SECOND_APPROVAL_REQUIRED",
            "Second confirmation required",
            "Complete the second approval in your browser.",
          );
        const order = (
          await tx.query(
            "INSERT INTO orders(user_id,quote_id,placed_at) VALUES($1,$2,$3) RETURNING id",
            [user, id, s.at],
          )
        ).rows[0];
        for (const l of s.lines)
          await tx.query(
            `INSERT INTO order_items(user_id,order_id,dish_id,quantity,unit_price,modifier_snapshot)
 VALUES($1,$2,$3,$4,$5,$6)`,
            [
              user,
              order.id,
              l.dish,
              l.quantity,
              l.price,
              JSON.stringify(l.modifiers),
            ],
          );
        await tx.query(
          "INSERT INTO order_history(user_id,order_id,status,changed_at) VALUES($1,$2,'placed',$3)",
          [user, order.id, s.at],
        );
        await tx.query("DELETE FROM carts WHERE user_id=$1 AND id=$2", [
          user,
          s.head.id,
        ]);
        return order;
      }),
  };
}
function approvals(amount: number) {
  return amount > 200000 ? 2 : 1;
}
function summary(s: Awaited<ReturnType<typeof snapshot>>, expires: Date) {
  const fee = Number(s.head.delivery_fee);
  return {
    restaurant_id: s.head.restaurant_id,
    untrusted_restaurant_name: untrusted(s.head.name),
    items: s.lines.map((l) => ({
      dish_id: l.dish,
      untrusted_name: l.untrusted_name,
      quantity: l.quantity,
      base_paise: Number(l.base),
      modifiers: l.modifiers.map((m) => ({
        modifier_id: m.id,
        untrusted_name: m.untrusted_name,
        extra_paise: Number(m.extra_price),
      })),
      unit_paise: l.price,
      line_paise: l.price * l.quantity,
      allergens: [
        ...new Set<string>([
          ...l.allergens,
          ...l.modifiers.flatMap((m) => m.allergens),
        ]),
      ],
    })),
    subtotal_paise: s.amount - fee,
    delivery_fee_paise: fee,
    total_paise: s.amount,
    eta_min: s.minutes,
    allergen_status: "no_declared_conflict" as const,
    expires_at: expires.toISOString(),
    approvals_required: approvals(s.amount),
  };
}
async function lock(tx: PoolClient, user: string, id: string) {
  const q = (
    await tx.query(
      "SELECT * FROM checkout_quotes WHERE user_id=$1 AND id=$2 FOR UPDATE",
      [user, id],
    )
  ).rows[0];
  if (!q?.snapshot_hash)
    throw new Refusal(
      "QUOTE_NOT_FOUND",
      "Quote unavailable",
      "Check your account and prepare a fresh quote.",
    );
  return q;
}
async function checked(
  tx: PoolClient,
  user: string,
  id: string,
  clock: () => Date,
  locked?: Record<string, any>,
) {
  const q = locked ?? (await lock(tx, user, id));
  if (q.expires_at <= clock())
    throw new Refusal(
      "QUOTE_EXPIRED",
      "Confirmation expired",
      "Prepare a fresh quote and review it again.",
    );
  const s = await snapshot(tx, user, q.address_id, clock);
  if (q.expires_at <= s.at)
    throw new Refusal(
      "QUOTE_EXPIRED",
      "Confirmation expired",
      "Prepare a fresh quote and review it again.",
    );
  if (q.snapshot_hash !== s.hash || Number(q.total) !== s.amount)
    throw new Refusal(
      "QUOTE_CHANGED",
      "Quote changed",
      "Review the changes and prepare a fresh quote.",
    );
  return { q, s };
}
