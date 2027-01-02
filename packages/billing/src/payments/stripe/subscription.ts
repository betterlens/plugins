import type Stripe from "stripe";
import type { DBAdapter } from "better-auth";
import { validInterval } from "../../catalog.js";
import { identifier } from "../../credits/schema.js";
import { accountKey } from "../../accounts.js";
import type { PlanSnapshot } from "../../subscriptions/index.js";
import type { StripeOptions } from "./index.js";

export function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

// A paid invoice can also contain free items. Check each line after discounts.
export function positiveLine(line: Stripe.InvoiceLineItem) {
  const discount = line.discount_amounts?.reduce((sum, d) => sum + d.amount, 0) ?? 0;
  return line.amount > discount;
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

export interface InvoicePayment<P> {
  id: string;
  subscriptionId: string;
  itemId: string;
  reference: string;
  paidPlan: P;
  start: number;
  end: number;
  change: boolean;
}

// Read the customer's current subscriptions. A notification can concern a previous subscription.
export async function subscription<P extends string>(
  { client, catalog, now, livemode }: StripeOptions<P>,
  customer: string,
  currentId: string | null,
  invoice?: InvoicePayment<P>,
): Promise<PlanSnapshot<P> | null> {
  const page = await client.subscriptions.list({ customer, limit: 100 });
  if (page.has_more) throw new Error("Too many Stripe subscriptions");
  const candidates = page.data.filter((s) => s.status !== "canceled" && s.status !== "incomplete_expired");
  if (candidates.some((s) => s.livemode !== livemode || stripeId(s.customer) !== customer))
    throw new Error("Unexpected Stripe subscription");
  const open = candidates.filter((s) => !licenseOffer(s, catalog));
  if (!open.length) return null;

  if (invoice && open.some((s) => s.id === invoice.subscriptionId && s.status !== "active"))
    return { retry: true, invoice };

  const active = open.filter((s) => s.status === "active" || s.status === "trialing");
  const current = open.find((s) => s.id === currentId);
  // A paused or overdue owner cannot be displaced. Never pick a winner by list order.
  if (current && !active.includes(current))
    return {
      blocked: "web",
      conflict: active.length ? "web" : undefined,
      invoice: active.some((s) => s.id === invoice?.subscriptionId) ? invoice : undefined,
    };
  const sub = current ?? (active.length === 1 ? active[0] : undefined);
  if (!sub)
    return {
      blocked: "web",
      conflict: active.length > 1 ? "web" : undefined,
      invoice: active.some((s) => s.id === invoice?.subscriptionId) ? invoice : undefined,
    };
  const { item, plan } = planItem(sub, catalog.stripe.products);
  if (!validInterval(item.price.recurring, catalog.allowances[plan]))
    throw new Error("Unexpected Stripe plan interval");
  const expiresAt = subscriptionExpiry(sub, item);
  let startsAt = new Date(item.current_period_start * 1000);
  let period = { id: periodId(sub.id, item.current_period_start) };
  const conflict = active.length > 1 ? ("web" as const) : undefined;
  const separate = invoice && invoice.subscriptionId !== sub.id;
  if (invoice && !separate && invoice.end * 1000 > +now()) {
    if (invoice.itemId !== item.id) throw new Error("Stripe subscription item mismatch");
    if (invoice.change) {
      if (
        invoice.end !== item.current_period_end ||
        invoice.start < item.current_period_start ||
        invoice.paidPlan !== plan
      )
        throw new Error("Unconfirmed Stripe plan change");
      startsAt = new Date(invoice.start * 1000);
      period = invoice;
    } else if (invoice.id === period.id) {
      period = invoice;
    } else if (invoice.start >= item.current_period_end || invoice.end <= item.current_period_start) {
      // The subscription snapshot can be on either side of this paid term.
      if (sub.cancel_at && sub.cancel_at <= invoice.start) throw new Error("Unconfirmed Stripe renewal");
      return {
        source: "web",
        subscriptionId: sub.id,
        conflict,
        plan: invoice.paidPlan,
        startsAt: new Date(invoice.start * 1000),
        expiresAt: new Date(Math.min(invoice.end, sub.cancel_at ?? invoice.end) * 1000),
        period: invoice,
      };
    } else if (invoice.start > item.current_period_start) {
      // A new cycle overlaps Stripe's current dates. Keep its receipt until Stripe confirms the switch.
      return { retry: true, invoice };
    } else return { ignored: true, reason: "older_period" };
  }
  if (expiresAt <= now()) return { blocked: "web", conflict, expiredAt: expiresAt };
  return {
    source: "web",
    subscriptionId: sub.id,
    conflict,
    plan,
    startsAt,
    expiresAt,
    period: sub.status === "active" ? period : undefined,
    invoice: separate && active.some((s) => s.id === invoice.subscriptionId) ? invoice : undefined,
  };
}

export function subscriptionExpiry(sub: Stripe.Subscription, item: Stripe.SubscriptionItem) {
  const end = item.current_period_end;
  if (!Number.isSafeInteger(end) || end <= item.current_period_start)
    throw new Error("Invalid Stripe subscription period");
  return new Date(Math.min(end, sub.cancel_at ?? end) * 1000);
}

export function licenseOffer<P extends string>(
  sub: Stripe.Subscription,
  catalog: StripeOptions<P>["catalog"],
) {
  if (!catalog.licenseNames.length) return;
  const items = sub.items.data;
  const offer = catalog.stripe.entries.find(
    (entry) =>
      entry.kind === "license" && items.some((item) => stripeId(item.price.product) === entry.product),
  );
  if (
    offer &&
    (sub.items.has_more ||
      items.length !== 1 ||
      items[0]!.quantity !== 1 ||
      !validInterval(items[0]!.price.recurring))
  )
    throw new Error("Expected one recurring license per subscription");
  return offer;
}

function planItem<P extends string>(sub: Stripe.Subscription, products: Record<string, P>) {
  const items = sub.items.data.flatMap((item) => {
    const plan = products[stripeId(item.price.product) ?? ""];
    return plan ? [{ item, plan }] : [];
  });
  if (sub.items.has_more || items.length !== 1) throw new Error("Expected one mapped Stripe plan");
  return items[0]!;
}
