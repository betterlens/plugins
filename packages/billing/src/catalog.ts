import { z } from "zod";

const id = z
  .string()
  .min(1)
  .refine((value) => value === value.trim(), "Unexpected whitespace in ID");
const stripeOffer = z.strictObject({ product: id, price: id });
const prices = {
  stripe: stripeOffer.optional(),
  revenuecat: z.strictObject({ ios: id, android: id }).optional(),
};
const settings = z.strictObject({
  subscriptions: z.record(id, z.strictObject({ credits: z.int().nonnegative(), ...prices })).optional(),
  packs: z.record(id, z.strictObject({ credits: z.int().positive(), ...prices })).optional(),
  licenses: z
    .record(
      id,
      z.strictObject({
        stripe: stripeOffer,
        maxDevices: z.int().min(1).max(1000).default(1),
        maxReplacementsPerMonth: z.int().min(0).max(1000).default(2),
      }),
    )
    .optional(),
});

export type Settings = z.input<typeof settings>;
export type StripeOffer = z.input<typeof stripeOffer>;
export type Provider = "stripe" | "revenuecat";
export type Catalog<P extends string> = ReturnType<typeof catalog<P>>;
export type Names<C, K extends keyof Settings> = K extends keyof C
  ? Extract<keyof NonNullable<C[K]>, string>
  : never;
export type Plan<C> = "free" | Names<C, "subscriptions">;

type Entry = {
  name: string;
  kind: "subscription" | "pack" | "license";
};
type MobileProduct = { id: string; store: "app_store" | "play_store" };

// Only plans with a monthly credit allowance require a one-month Stripe price.
export function validInterval(recurring: { interval: string; interval_count: number } | null, credits = 0) {
  return (
    !!recurring &&
    Number.isSafeInteger(recurring.interval_count) &&
    recurring.interval_count > 0 &&
    (credits === 0 || (recurring.interval === "month" && recurring.interval_count === 1))
  );
}

export function storeKey(store: string, id: string) {
  return store.toLowerCase() + ":" + id;
}

function channel<P extends string, Product extends StripeOffer | MobileProduct>() {
  type Offer = Entry & Product;
  const products: Record<string, P> = Object.create(null);
  const topUps: Record<string, { name: string; credits: number }> = Object.create(null);
  const entries: Offer[] = [];
  const seen = new Set<string>();
  function add(entry: Offer, credits?: number) {
    const key = "store" in entry ? storeKey(entry.store, entry.id) : entry.product;
    if (seen.has(key)) throw new Error("Duplicate billing ID: " + key);
    seen.add(key);
    entries.push(entry);
    if (entry.kind === "subscription") products[key] = entry.name as P;
    if (entry.kind === "pack") topUps[key] = { name: entry.name, credits: credits! };
  }
  return { entries, products, topUps, add };
}

/* Compile a single catalog for startup, checkout, webhooks and the verification CLI. */
export function catalog<P extends string>(input: unknown, providers: Provider[], entitlement?: string) {
  const { subscriptions, packs, licenses } = settings.parse(input);
  const stripe = channel<P, StripeOffer>();
  const revenuecat = channel<P, MobileProduct>();
  const stripePrices = new Set<string>();
  const names = ["free"] as P[];
  const allowances: Record<string, number> = Object.create(null);
  const licenseNames = Object.keys(licenses ?? {});
  const web = providers.includes("stripe");
  const mobile = providers.includes("revenuecat");
  if (!providers.length || providers.some((p) => p !== "stripe" && p !== "revenuecat"))
    throw new Error("Expected Stripe or RevenueCat");

  for (const [kind, group] of [
    ["subscription", subscriptions],
    ["pack", packs],
    ["license", licenses],
  ] as const) {
    if (!group) continue;
    if (!Object.keys(group).length) throw new Error("Empty " + kind + " section");
    const used = new Set(["free"]);
    for (const [name, item] of Object.entries(group)) {
      const key = name.toLowerCase();
      if (used.has(key)) throw new Error("Reserved or duplicate billing name: " + name);
      used.add(key);
      if (web !== !!item.stripe) throw new Error("Unexpected or missing stripe offer for " + name);
      if (item.stripe) {
        const { price } = item.stripe;
        if (stripePrices.has(price)) throw new Error("Duplicate Stripe price: " + price);
        stripePrices.add(price);
        stripe.add({ name, kind, ...item.stripe }, "credits" in item ? item.credits : undefined);
      }
      if (!("credits" in item)) continue;
      if (kind === "subscription") {
        names.push(name as P);
        allowances[name] = item.credits;
      }
      if (mobile !== !!item.revenuecat)
        throw new Error("Unexpected or missing revenuecat products for " + name);
      if (item.revenuecat) {
        revenuecat.add({ name, kind, id: item.revenuecat.ios, store: "app_store" }, item.credits);
        revenuecat.add({ name, kind, id: item.revenuecat.android, store: "play_store" }, item.credits);
      }
    }
  }

  const hasSubscriptions = names.length > 1;
  const hasPacks = !!Object.keys(packs ?? {}).length;
  if (!stripe.entries.length && !revenuecat.entries.length) throw new Error("Empty billing catalog");
  if (mobile && !revenuecat.entries.length) throw new Error("Unused RevenueCat provider");
  if (mobile && hasSubscriptions && !entitlement?.trim()) throw new Error("Missing RevenueCat entitlement");
  return {
    providers,
    names,
    allowances,
    stripe,
    revenuecat,
    entitlement: entitlement ?? "",
    licenseNames,
    licenseLimits: new Map(Object.entries(licenses ?? {})),
    hasPacks,
    hasSubscriptions,
    hasCredits: hasPacks || Object.values(allowances).some((n) => n > 0),
  };
}
