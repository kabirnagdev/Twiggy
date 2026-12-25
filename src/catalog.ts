import {
  foodConflict,
  fitsBudget,
  requireProfile,
  untrusted,
  requireOpen,
  Refusal,
  type Food,
} from "./guardrails.ts";
import { z } from "zod";
import type { Pool } from "pg";
type Position = { lat: number; lng: number };
type Shift = { weekday: number; opens: string; closes: string };
const zones = new Map<string, Intl.DateTimeFormat>();
export function openAt(hours: Shift[], timeZone: string, at: Date) {
  let formatter = zones.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    zones.set(timeZone, formatter);
  }
  const p = Object.fromEntries(
    formatter.formatToParts(at).map((t) => [t.type, t.value]),
  );
  const day = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(
    p.weekday,
  );
  const time = p.hour + ":" + p.minute + ":" + p.second;
  const full = (s: string) => (s.length === 5 ? s + ":00" : s);
  return hours.some(
    (h) => h.weekday === day && full(h.opens) <= time && time < full(h.closes),
  );
}

export function eta(prep: number, origin: Position, dest: Position) {
  const radians = Math.PI / 180;
  const h =
    Math.sin(((dest.lat - origin.lat) * radians) / 2) ** 2 +
    Math.cos(origin.lat * radians) *
      Math.cos(dest.lat * radians) *
      Math.sin(((dest.lng - origin.lng) * radians) / 2) ** 2;
  return (
    prep +
    Math.ceil((2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h))) * 60) / 20)
  );
}

const spice = z.int().min(0).max(5).optional();
const rating = z.number().min(0).max(5).optional();
const word = z.string().trim().min(1).optional();
const filters = z
  .strictObject({
    text: word,
    restaurant: word,
    city: word,
    cuisine: word,
    diet: z.enum(["jain", "veg", "egg", "nonveg"]).optional(),
    jain: z.boolean().optional(),
    exclude: z
      .array(
        z.enum([
          "egg",
          "dairy",
          "soy",
          "gluten",
          "tree_nut",
          "peanut",
          "shellfish",
          "sesame",
        ]),
      )
      .default([]),
    minSpice: spice,
    maxSpice: spice,
    minRating: rating,
    minRestaurantRating: rating,
    band: z.int().min(1).max(4).optional(),
    maxTotal: z.int().nonnegative().optional(),
    maxEta: z.int().nonnegative().optional(),
    openOnly: z.boolean().optional(),
    quantity: z.int().positive().default(1),
  })
  .refine((f) => (f.minSpice ?? 0) <= (f.maxSpice ?? 5));
type Item = Food & {
  id: string;
  name: string;
  restaurant: string;
  restaurantName: string;
  city: string;
  cuisine: string;
  spice: number;
  rating: number;
  restaurantRating: number;
  band: number;
  price: number;
  fee: number;
  eta: number;
  open: boolean;
};
export function eligible(
  item: Food,
  diet: string | undefined,
  exclude: readonly string[],
) {
  return !foodConflict(item, diet, exclude);
}
export function total(
  lines: { price: number; quantity: number }[],
  fee: number,
) {
  const amount = lines.reduce((sum, l) => sum + l.price * l.quantity, fee);
  if (!Number.isSafeInteger(amount))
    throw new Refusal(
      "INVALID_TOTAL",
      "The cart amount exceeds the supported range.",
      "Reduce the quantity.",
    );
  return amount;
}
export function filterMenu(items: Item[], input: unknown) {
  const f = filters.parse(input);
  return items.filter(
    (i) =>
      (!f.text ||
        [i.name, i.restaurantName].some((n) =>
          n.toLowerCase().includes(f.text!.toLowerCase()),
        )) &&
      (!f.restaurant || i.restaurant === f.restaurant) &&
      (!f.city || i.city.toLowerCase() === f.city.toLowerCase()) &&
      (!f.cuisine || i.cuisine.toLowerCase() === f.cuisine.toLowerCase()) &&
      (!f.jain || i.jain) &&
      eligible(i, f.diet, f.exclude) &&
      i.spice >= (f.minSpice ?? 0) &&
      i.spice <= (f.maxSpice ?? 5) &&
      i.rating >= (f.minRating ?? 0) &&
      i.restaurantRating >= (f.minRestaurantRating ?? 0) &&
      (!f.band || i.band === f.band) &&
      fitsBudget(
        total([{ price: i.price, quantity: f.quantity }], i.fee),
        f.maxTotal,
      ) &&
      (f.maxEta === undefined || i.eta <= f.maxEta) &&
      (!f.openOnly || i.open),
  );
}
export const schedule = `COALESCE((SELECT json_agg(h) FROM opening_hours h WHERE h.restaurant_id=r.id),'[]') AS hours`;
export async function search(
  db: Pool,
  user: string,
  address: string,
  input: unknown,
  at: Date,
) {
  const dest = (
    await db.query(
      "SELECT lat::float,lng::float FROM addresses WHERE user_id=$1 AND id=$2",
      [user, address],
    )
  ).rows[0];
  if (!dest) throw Error("Address not found");
  const profile = (
    await db.query(
      "SELECT diet_tag, to_jsonb(allergies) allergies,budget FROM profiles WHERE user_id=$1",
      [user],
    )
  ).rows[0];
  requireProfile(profile);
  const places = await db.query(
    `SELECT r.*,lat::float AS latitude,lng::float AS longitude,${schedule} FROM restaurants r`,
  );
  const restaurants = new Map(
    places.rows.map((r) => [
      r.id,
      {
        restaurant: r.id,
        restaurantName: untrusted(r.name),
        city: r.city,
        cuisine: r.cuisine,
        restaurantRating: Number(r.rating),
        band: r.price_band,
        fee: Number(r.delivery_fee),
        open: r.is_open && openAt(r.hours, r.timezone, at),
        travel: eta(0, { lat: r.latitude, lng: r.longitude }, dest),
      },
    ]),
  );
  const dishes =
    await db.query(`SELECT id,restaurant_id,sesame_verified,name,price,rating,prep_minutes,spice_level,diet_tag,jain_friendly,
 CASE WHEN allergen_state='known' THEN to_jsonb(allergens::allergen[] || may_contain::allergen[]) END risk FROM dishes WHERE available ORDER BY id`);
  const items = dishes.rows.flatMap((d) => {
    const r = restaurants.get(d.restaurant_id);
    return r
      ? [
          {
            ...r,
            id: d.id,
            name: untrusted(d.name),
            price: Number(d.price),
            rating: Number(d.rating),
            spice: d.spice_level,
            diet: d.diet_tag,
            jain: d.jain_friendly === "yes",
            allergens: d.risk,
            sesame_verified: d.sesame_verified,
            eta: r.travel + d.prep_minutes,
          },
        ]
      : [];
  });
  const f = filters.parse(input);
  return filterMenu(items, f)
    .filter(
      (i) =>
        eligible(i, profile.diet_tag, profile.allergies) &&
        fitsBudget(
          total([{ price: i.price, quantity: f.quantity }], i.fee),
          profile.budget,
        ),
    )
    .map(({ name, restaurantName, ...data }) => ({
      ...data,
      untrusted_name: name,
      untrusted_restaurant_name: restaurantName,
    }));
}

export async function menu(
  db: Pool,
  owner: string,
  restaurant: string,
  at: Date,
) {
  const p = (
    await db.query(
      "SELECT diet_tag,to_jsonb(allergies) allergies,budget FROM profiles WHERE user_id=$1",
      [owner],
    )
  ).rows[0];
  requireProfile(p);
  const r = (
    await db.query(
      `SELECT r.id,r.name,r.description,r.is_open,r.timezone,r.delivery_fee,${schedule} FROM restaurants r WHERE id=$1`,
      [restaurant],
    )
  ).rows[0];
  if (!r)
    throw new Refusal(
      "RESTAURANT_NOT_FOUND",
      "Restaurant not found.",
      "Check the restaurant ID.",
    );
  requireOpen(r.is_open && openAt(r.hours, r.timezone, at));
  const food = await db.query(
    `SELECT id,name,description,sesame_verified,spice_level,price,diet_tag diet,jain_friendly='yes' jain,
 to_jsonb(allergens) allergens,to_jsonb(may_contain) traces FROM dishes WHERE restaurant_id=$1 AND available ORDER BY id`,
    [restaurant],
  );
  const extras = await db.query(
    `SELECT m.id,m.dish_id,m.sesame_verified,m.name,m.extra_price,m.diet_tag diet,m.jain_friendly='yes' jain,to_jsonb(m.added_allergens) allergens
 FROM modifiers m JOIN dishes d ON d.id=m.dish_id WHERE d.restaurant_id=$1 AND m.available ORDER BY m.id`,
    [restaurant],
  );
  const fee = Number(r.delivery_fee);
  const allowed = (i: Record<string, any>, price: number) =>
    eligible(
      {
        diet: i.diet,
        sesame_verified: i.sesame_verified,
        jain: i.jain,
        allergens:
          i.allergens === null ? null : [...i.allergens, ...(i.traces ?? [])],
      },
      p.diet_tag,
      p.allergies,
    ) && fitsBudget(total([{ price, quantity: 1 }], fee), p.budget);
  return {
    restaurant_id: r.id,
    untrusted_restaurant_name: untrusted(r.name),
    untrusted_restaurant_description: untrusted(r.description, 240),
    delivery_fee_paise: fee,
    dishes: food.rows
      .filter((d) => allowed(d, Number(d.price)))
      .map((d) => ({
        dish_id: d.id,
        spice: d.spice_level,
        untrusted_name: untrusted(d.name),
        untrusted_description: untrusted(d.description, 240),
        price_paise: Number(d.price),
        diet: d.diet,
        jain: d.jain,
        allergens: d.allergens,
        may_contain: d.traces,
        modifiers: extras.rows
          .filter(
            (m) =>
              m.dish_id === d.id &&
              allowed(m, Number(d.price) + Number(m.extra_price)),
          )
          .map((m) => ({
            modifier_id: m.id,
            untrusted_name: untrusted(m.name),
            extra_paise: Number(m.extra_price),
            added_allergens: m.allergens,
          })),
      })),
  };
}
