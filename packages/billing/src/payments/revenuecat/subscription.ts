import { z } from "zod";
import { storeKey } from "../../catalog.js";
import type { Services } from "../../plugin.js";
import type { PlanSnapshot } from "../../subscriptions/index.js";

export type RevenueCatOptions<P extends string> = RevenueCatConfig & Services<P>;
export interface RevenueCatConfig {
  entitlement?: string;
  webhookToken: string;
  apiKey: string;
  environment: "SANDBOX" | "PRODUCTION";
  userPrefix?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const date = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const entitlement = z.object({
  product_identifier: z.string().min(1),
  product_plan_identifier: z.string().nullish(),
  expires_date: date.nullish(),
  grace_period_expires_date: date.nullish(),
});
const response = z.object({
  subscriber: z.object({
    entitlements: z.record(z.string(), z.unknown()),
    subscriptions: z.record(z.string(), z.unknown()),
  }),
});
const period = z.object({
  store: z.string().min(1),
  purchase_date: date.optional(),
  store_transaction_id: z.union([z.string().trim().min(1), z.int().positive()]).transform(String),
  product_plan_identifier: z.string().nullish(),
  expires_date: date,
  grace_period_expires_date: date.nullish(),
  period_type: z
    .string()
    .toLowerCase()
    .pipe(z.enum(["normal", "trial", "intro", "promotional", "prepaid"])),
  refunded_at: date.nullish(),
  ownership_type: z.enum(["PURCHASED", "FAMILY_SHARED"]).optional(),
  price: z.object({ amount: z.number() }).nullish(),
  is_sandbox: z.boolean(),
});

export function transactionId(environment: string, store: string, id: string) {
  return ["rc", environment, store.toLowerCase(), id].join(":");
}

// Webhooks carry product:basePlan. The customer API returns the two parts separately.
export function productPlan<P extends string>(
  products: Record<string, P>,
  store: string,
  product: string,
  base?: string | null,
) {
  const id = base ? product + ":" + base : product;
  return products[storeKey(store, id)];
}

function platform(store: string) {
  if (store === "app_store") return "ios" as const;
  if (store === "play_store") return "android" as const;
  throw new Error("Unexpected RevenueCat store");
}

// RevenueCat can report one entitlement backed by two concurrent purchases.
function otherPurchase(
  subscriptions: Record<string, unknown>,
  selected: string,
  products: Record<string, string>,
  now: number,
  sandbox: boolean,
) {
  for (const [product, item] of Object.entries(subscriptions)) {
    if (product === selected) continue;
    const parsed = period.safeParse(item);
    if (!parsed.success) continue;
    const p = parsed.data;
    if (
      p.is_sandbox !== sandbox ||
      p.refunded_at ||
      p.ownership_type === "FAMILY_SHARED" ||
      (p.purchase_date && +p.purchase_date > now) ||
      !productPlan(products, p.store, product, p.product_plan_identifier)
    )
      continue;
    if (+p.expires_date > now || (p.grace_period_expires_date && +p.grace_period_expires_date > now))
      return p;
  }
}

export interface Purchase<P extends string> {
  id: string;
  plan?: P;
  renewal: boolean;
  store: string;
  starts?: number;
  expires?: number;
}

/*
 * The subscriber response determines current access. An accompanying purchase
 * can fund the matching period once its product and dates have been verified.
 */
export async function subscriber<P extends string>(
  options: RevenueCatOptions<P>,
  appUserId: string,
  purchase?: Purchase<P>,
  protectLive = false,
  testEvent = false,
  currentId: string | null = null,
): Promise<PlanSnapshot<P> | null> {
  const result = await (options.fetch ?? fetch)(
    "https://api.revenuecat.com/v1/subscribers/" + encodeURIComponent(appUserId),
    { headers: { authorization: "Bearer " + options.apiKey }, signal: AbortSignal.timeout(10000) },
  );
  if (!result.ok) throw new Error("RevenueCat subscriber lookup failed (" + result.status + ")");
  const { subscriber } = response.parse(await result.json());
  const {
    entitlement: entitlementId,
    revenuecat: { products },
  } = options.catalog;
  const now = +options.now();
  const expected = purchase?.plan && (!purchase.expires || purchase.expires > now);
  const invoice = purchase?.plan
    ? { id: purchase.id, paidPlan: purchase.plan, ifClaimed: "access-only" as const }
    : undefined;
  if (!Object.hasOwn(subscriber.entitlements, entitlementId))
    return expected ? { retry: true, invoice } : null;
  const access = entitlement.parse(subscriber.entitlements[entitlementId]);
  // The v1 response keys subscriptions by product, with the base plan in a separate field.
  const product = access.product_identifier;
  const current = period.parse(subscriber.subscriptions[product]);
  if (testEvent && !current.is_sandbox) return { ignored: true };
  const environment = current.is_sandbox ? "SANDBOX" : "PRODUCTION";
  const testAccess = environment !== options.environment;
  const future = !!current.purchase_date && +current.purchase_date > now;
  if (testAccess) {
    if (!current.is_sandbox || current.store !== "app_store")
      throw new Error("Unexpected RevenueCat environment");
    if (expected) return { retry: true, invoice };
    if (protectLive) return { ignored: true };
    if (current.refunded_at) return null;
  }
  if (current.ownership_type === "FAMILY_SHARED") return null;
  const id = transactionId(environment, current.store, current.store_transaction_id);
  const source = platform(current.store);
  const basePlan = access.product_plan_identifier ?? current.product_plan_identifier;
  const plan = productPlan(products, current.store, product, basePlan);
  // A second purchase can already be verified while the entitlement still names the first.
  const other = otherPurchase(subscriber.subscriptions, product, products, now, current.is_sandbox);
  const matchesOther =
    other && purchase?.id === transactionId(environment, other.store, other.store_transaction_id);
  const newer = purchase?.starts && current.purchase_date && +current.purchase_date > purchase.starts;
  if (expected && id !== purchase.id && !matchesOther) {
    // An authenticated, non-overlapping renewal can precede or follow
    // the transaction currently displayed for this product.
    if (
      purchase.renewal &&
      purchase.store === current.store &&
      plan &&
      purchase.plan === plan &&
      purchase.starts &&
      purchase.expires &&
      (purchase.starts >= +current.expires_date ||
        (current.purchase_date && purchase.expires <= +current.purchase_date)) &&
      purchase.expires > purchase.starts &&
      !current.refunded_at &&
      !other
    ) {
      return {
        source,
        subscriptionId: purchase.id,
        plan,
        expiresAt: new Date(purchase.expires),
        startsAt: new Date(purchase.starts),
        period: { id: purchase.id, reference: purchase.id, paidPlan: plan, ifClaimed: "access-only" },
      };
    }
    if (!newer) return { retry: true, invoice };
  }
  if (expected && id === purchase.id && purchase.plan !== plan)
    throw new Error("RevenueCat product mismatch");
  if (current.refunded_at) {
    const refund = {
      reference: id,
      paymentAmount: 1,
      refundAmount: 1,
      adjustedAt: +current.refunded_at,
      existingOnly: !plan,
    };
    return { refund };
  }
  if (future && currentId !== id && !testEvent && !(purchase?.renewal && purchase.id === id))
    return expected ? { retry: true, invoice } : { ignored: true };
  if (!plan) throw new Error("Unmapped RevenueCat product");
  if (
    current.purchase_date &&
    access.expires_date &&
    access.expires_date <= current.purchase_date &&
    current.expires_date > current.purchase_date
  )
    return { retry: true, invoice };
  const end =
    access.expires_date && access.expires_date < current.expires_date
      ? access.expires_date
      : current.expires_date;
  const grace = access.grace_period_expires_date ?? current.grace_period_expires_date;
  const expiresAt = grace && grace > end ? grace : end;
  if (expected && id === purchase.id && expiresAt.getTime() <= now) return { retry: true, invoice };
  const subscription = {
    source,
    subscriptionId: id,
    plan,
    expiresAt,
    startsAt: current.purchase_date,
    conflict: other && platform(other.store),
    invoice: matchesOther ? invoice : undefined,
  };
  if (testAccess) return subscription;
  if (current.period_type === "trial" || current.period_type === "promotional" || current.price?.amount === 0)
    return subscription;

  const paid = (current.price?.amount ?? 0) > 0 || id === purchase?.id;
  return {
    ...subscription,
    period: { id, reference: id, paidPlan: paid ? plan : undefined, ifClaimed: "access-only" },
  };
}
