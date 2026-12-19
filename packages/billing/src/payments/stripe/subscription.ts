import type Stripe from "stripe";
import type { DBAdapter } from "better-auth";
import { identifier } from "../../credits/schema.js";
import { accountKey } from "../../accounts.js";
import type { PlanSnapshot } from "../../subscriptions/index.js";
import type { StripeOptions } from "./index.js";

export function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

export function periodId(subscriptionId: string, start: number) {
  return "stripe:" + identifier(subscriptionId) + ":" + start;
}

export async function customerFor(db: DBAdapter, userId: string) {
  const account = await db.findOne<{ stripeCustomerId: string | null }>({
    model: "billingAccounts",
    where: accountKey(userId),
    select: ["stripeCustomerId"],
  });
  return account?.stripeCustomerId;
}

export async function userFor(db: DBAdapter, customer?: string) {
  if (!customer) throw new Error("Missing Stripe customer");
  const account = await db.findOne<{ userId: string }>({
    model: "billingAccounts",
    where: [{ field: "stripeCustomerId", value: identifier(customer) }],
    select: ["userId"],
  });
  if (!account) throw new Error("No linked user for Stripe customer");
  return { userId: account.userId, customer };
}

// Read the customer's current subscriptions. A notification can concern a previous subscription.
export async function subscription<P extends string>(
  { client, catalog, now, live }: StripeOptions<P>,
  customer: string,
  currentId: string | null,
): Promise<PlanSnapshot<P> | null> {
  const page = await client.subscriptions.list({ customer, limit: 100 });
  if (page.has_more) throw new Error("Too many Stripe subscriptions");
  const open = page.data.filter((s) => s.status !== "canceled" && s.status !== "incomplete_expired");
  if (open.some((s) => s.livemode !== live || stripeId(s.customer) !== customer))
    throw new Error("Unexpected Stripe subscription");
  if (!open.length) return null;

  const active = open.filter((s) => s.status === "active" || s.status === "trialing");
  const current = open.find((s) => s.id === currentId);
  // A paused or overdue owner cannot be displaced. Never pick a winner by list order.
  if (current && !active.includes(current))
    return { blocked: "web", conflict: active.length ? "web" : undefined };
  const sub = current ?? (active.length === 1 ? active[0] : undefined);
  if (!sub) return { blocked: "web", conflict: active.length > 1 ? "web" : undefined };
  const { item, plan } = planItem(sub, catalog.stripe.products);
  const interval = item.price.recurring;
  if (interval?.interval !== "month" || interval.interval_count !== 1)
    throw new Error("Expected a monthly Stripe subscription");
  const end = item.current_period_end;
  const expiresAt = new Date(Math.min(end, sub.cancel_at ?? end) * 1000);
  // A stale period deadline does not confirm the end of an open Stripe subscription.
  if (expiresAt <= now()) return { blocked: "web", conflict: active.length > 1 ? "web" : undefined };
  return {
    source: "web",
    subscriptionId: sub.id,
    conflict: active.length > 1 ? "web" : undefined,
    plan,
    expiresAt,
    period: sub.status === "active" ? { id: periodId(sub.id, item.current_period_start) } : undefined,
  };
}

function planItem<P extends string>(sub: Stripe.Subscription, products: Record<string, P>) {
  const items = sub.items.data.flatMap((item) => {
    const plan = products[stripeId(item.price.product) ?? ""];
    return plan ? [{ item, plan }] : [];
  });
  if (sub.items.has_more || items.length !== 1) throw new Error("Expected one mapped Stripe plan");
  return items[0]!;
}
