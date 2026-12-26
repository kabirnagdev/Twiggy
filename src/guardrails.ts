import { z } from "zod";

type Detail = Record<string, string | number | string[]>;
export class Refusal extends Error {
  readonly code: string;
  readonly next: string;
  readonly details: Detail;
  constructor(
    code: string,
    message: string,
    next: string,
    details: Detail = {},
  ) {
    super(message);
    this.code = code;
    this.next = next;
    this.details = details;
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      next: this.next,
      ...this.details,
    };
  }
}

export function untrusted(value: string, limit = 96) {
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, limit)
    .join("");
}

export function checkCartQuantity(lines: { quantity: number }[]) {
  const max = 100;
  if (lines.reduce((sum, line) => sum + line.quantity, 0) > max)
    throw new Refusal(
      "QUANTITY_LIMIT",
      "The cart exceeds the quantity limit.",
      "Reduce the cart to " + max + " portions or fewer.",
      { max_quantity: max },
    );
}

export const addInput = z.strictObject({
  dish_id: z.string().min(1).max(100),
  quantity: z.int().positive().max(2147483647).default(1),
  modifier_ids: z.array(z.uuid().toLowerCase()).max(50).default([]),
  version: z.int().nonnegative().optional(),
});

export type Food = {
  sesame_verified?: boolean;
  diet: string;
  jain: boolean;
  allergens: readonly string[] | null;
};
type Profile = { diet_tag: string; allergies: string[]; budget: string | null };
export function requireProfile(row: unknown): asserts row is Profile {
  const p = row as Profile | undefined;
  if (
    !p ||
    !["veg", "jain", "egg", "nonveg", "vegan"].includes(p.diet_tag) ||
    !Array.isArray(p.allergies)
  )
    throw new Refusal(
      "UNKNOWN_CONSTRAINTS",
      "Diet or allergy information is missing.",
      "Have the account owner verify the saved profile before ordering.",
    );
}

export function foodConflict(
  item: Food,
  diet: string | undefined,
  exclude: readonly string[],
) {
  if (!Array.isArray(item.allergens)) return "UNKNOWN_ALLERGENS";
  // No vegan certification exists in the seed. Vegetarian and dairy-free are insufficient.
  if (diet === "vegan") return "UNKNOWN_DIET";
  if (!["veg", "egg", "jain", "nonveg"].includes(item.diet))
    return "UNKNOWN_DIET";
  if (item.allergens.some((a) => exclude.includes(a))) return "ALLERGEN_RISK";
  if (exclude.includes("sesame") && !item.sesame_verified)
    return "UNKNOWN_ALLERGENS";
  if (diet === "jain" && (!item.jain || !["veg", "jain"].includes(item.diet)))
    return "DIET_CONFLICT";
  if (diet === "veg" && !["veg", "jain"].includes(item.diet))
    return "DIET_CONFLICT";
  if (diet === "egg" && item.diet === "nonveg") return "DIET_CONFLICT";
  if (diet === "unknown") return "UNKNOWN_DIET";
}
export function requireFood(
  item: Food & { available: boolean },
  p: Profile,
  ids: Detail,
) {
  if (!item.available)
    throw new Refusal(
      "UNAVAILABLE",
      "Unavailable dish or modifier.",
      "Refresh the menu and choose an available option.",
      ids,
    );
  const reason = foodConflict(item, p.diet_tag, p.allergies);
  if (!reason) return;
  const messages = {
    UNKNOWN_ALLERGENS: "Allergen information is missing.",
    UNKNOWN_DIET: "Diet information is missing.",
    ALLERGEN_RISK:
      "An ingredient or trace allergen conflicts with the saved profile.",
    DIET_CONFLICT: "The selection conflicts with the saved diet.",
  };
  throw new Refusal(
    reason,
    messages[reason],
    "Remove the affected dish or modifier and select a verified alternative.",
    reason === "ALLERGEN_RISK"
      ? {
          ...ids,
          allergens: item.allergens!.filter((a) => p.allergies.includes(a)),
        }
      : ids,
  );
}
export function requireOpen(open: boolean) {
  if (!open)
    throw new Refusal(
      "CLOSED",
      "Restaurant closed or unavailable.",
      "Choose an open restaurant or retry during opening hours.",
    );
}
export function fitsBudget(
  amount: number,
  budget: string | number | null | undefined,
) {
  return budget == null || amount <= Number(budget);
}
export function checkBudget(amount: number, fee: number, p: Profile) {
  if (p.budget != null && !fitsBudget(amount, p.budget))
    throw new Refusal(
      "OVER_BUDGET",
      "Final total including delivery exceeds the saved budget.",
      "Reduce the quantity or choose a cheaper item.",
      {
        budget_paise: Number(p.budget),
        total_paise: amount,
        fee_paise: fee,
        shortfall_paise: amount - Number(p.budget),
      },
    );
}
