import type { DBAdapter } from "better-auth";
import type Stripe from "stripe";
import { syncLicense } from "./licenses.js";
import { amount } from "../../credits/schema.js";
import { receiptOwner } from "../../credits/payments.js";
import type { StripeOptions } from "./index.js";
import {
  stripeId,
  periodId,
  positiveLine,
  subscription,
  userFor,
  type InvoicePayment,
} from "./subscription.js";

/* Prefer a full cycle over any adjustments bundled into the same invoice. */
async function paidPeriod<P extends string>({ client, catalog }: StripeOptions<P>, invoice: Stripe.Invoice) {
  if (invoice.status !== "paid" || !(invoice.amount_paid > 0)) return;
  const sub = stripeId(invoice.parent?.subscription_details?.subscription);
  // Standalone invoices have a null parent. Older webhook formats omit the field.
  if (invoice.parent === undefined || (!sub && invoice.billing_reason?.startsWith("subscription")))
    throw new Error("Missing Stripe invoice parent. Check the webhook API version");
  if (!sub) return;
  const lines = invoice.lines.has_more
    ? client.invoices.listLineItems(invoice.id, { limit: 100 })
    : invoice.lines.data;
  let paid: InvoicePayment<P> | undefined;
  let upgrade: InvoicePayment<P> | undefined;
  for await (const line of lines) {
    const details = line.parent?.subscription_item_details;
    if (line.parent === undefined || (line.parent?.type === "subscription_item_details" && !details))
      throw new Error("Missing Stripe invoice line parent");
    if (!details) continue;
    const product = line.pricing?.price_details?.product;
    if (!details.subscription_item || typeof details.proration !== "boolean" || !product)
      throw new Error("Incomplete Stripe subscription line");
    if (details.subscription && details.subscription !== sub) throw new Error("Stripe invoice mismatch");
    const plan = catalog.stripe.products[product];
    if (!plan || !positiveLine(line)) continue;
    const { start, end } = line.period;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start)
      throw new Error("Invalid Stripe invoice period");
    const purchase = {
      id: details.proration ? "stripe:" + invoice.id : periodId(sub, start),
      subscriptionId: sub,
      itemId: details.subscription_item,
      paidPlan: plan,
      reference: "stripe:" + invoice.id,
      start,
      end,
      change: details.proration,
    };
    if (details.proration) {
      if (invoice.billing_reason !== "subscription_update") continue;
      if (upgrade) throw new Error("Ambiguous Stripe upgrade");
      upgrade = purchase;
    } else {
      if (paid) throw new Error("Ambiguous Stripe invoice");
      paid = purchase;
    }
  }
  return paid ?? upgrade;
}

export async function grantInvoice<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  invoice: Stripe.Invoice,
) {
  const payment = await paidPeriod(options, invoice);
  if (!payment) return "no_eligible_invoice_line";
  const { userId, customer } = await userFor(db, stripeId(invoice.customer));
  return options.subscriptions!.sync(userId, "stripe", async (currentId) => {
    const state = await subscription(options, customer, currentId, payment);
    if (state || payment.end * 1000 <= +options.now()) return state;
    // A replay after cancellation is final. A new invoice without a visible subscription must retry.
    const settled = await db.findOne({
      model: "billingPeriods",
      where: [
        { field: "periodId", value: payment.id },
        { field: "userId", value: userId },
      ],
    });
    return settled ? null : { retry: true, invoice: payment };
  });
}

/* One verified line item determines the effect of a one-time checkout. */
async function oneTimeItem<P extends string>({ client, catalog }: StripeOptions<P>, sessionId: string) {
  if (!catalog.hasPacks) return;
  const items = await client.checkout.sessions.listLineItems(sessionId, { limit: 2 });
  const item = items.data[0];
  const product = stripeId(item?.price?.product);
  if (!product || !item) throw new Error("Missing Stripe checkout product");
  const offer = catalog.stripe.entries.find((e) => e.product === product && e.kind === "pack");
  if (!offer) return;
  if (items.has_more || items.data.length !== 1) throw new Error("Expected one Stripe item");
  const quantity = amount(item.quantity ?? 0);
  return { ...offer, quantity };
}

export async function grantPurchase<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  session: Stripe.Checkout.Session,
  paidAt: Date,
) {
  if (session.mode !== "payment" || session.payment_status !== "paid" || (session.amount_total ?? 0) <= 0)
    return "no_paid_pack";
  if (!Number.isFinite(+paidAt)) throw new Error("Invalid payment date");
  const item = await oneTimeItem(options, session.id);
  if (!item) return "unmapped_pack";
  const { userId } = await userFor(db, stripeId(session.customer));
  const reference = "stripe:" + session.id;
  const pack = options.catalog.stripe.topUps[item.product]!;
  const result = await options.wallet!.commands.purchase(userId, reference, item.quantity * pack.credits, {
    productId: item.name,
    quantity: item.quantity,
    purchasedAt: paidAt,
  });
  return { ignored: !result.applied };
}

export async function syncRefund<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  chargeId?: string,
) {
  const { client, wallet, licenses } = options;
  if (!chargeId) return "no_charge";
  // A failed or canceled refund can reduce the cumulative total again.
  const adjustedAt = Date.now();
  const charge = await client.charges.retrieve(chargeId);
  const customer = stripeId(charge.customer);
  const intent = stripeId(charge.payment_intent);
  if (!customer || !intent) return "no_linked_payment";
  const adjustment = { paymentAmount: charge.amount, refundAmount: charge.amount_refunded, adjustedAt };

  async function apply(reference: string, isCreditPayment: () => Promise<boolean>) {
    const change = { ...adjustment, reference };
    let owner = await receiptOwner(db, change);
    // Previous purchases stay refundable even if the price was removed from the catalog.
    if (owner === undefined) {
      if (!(await isCreditPayment())) return "no_matching_payment";
      owner = (await userFor(db, customer)).userId;
    }
    if (!owner) return "deleted_owner";
    if (!(await wallet!.commands.refund(owner, change)).applied) return "unchanged_refund";
  }

  const sessions = await client.checkout.sessions.list({ payment_intent: intent, limit: 2 });
  if (sessions.data.length > 1) throw new Error("Ambiguous Stripe checkout");
  const session = sessions.data[0];
  if (session?.mode === "payment") {
    if (stripeId(session.customer) !== customer) throw new Error("Stripe customer mismatch");
    if (!wallet) return "credits_disabled";
    return apply("stripe:" + session.id, async () => !!(await oneTimeItem(options, session.id)));
  }
  if (!licenses && !(wallet && options.subscriptions)) return "subscriptions_disabled";
  const invoices = await client.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: intent },
    status: "paid",
    limit: 2,
  });
  if (invoices.data.length > 1) throw new Error("Ambiguous Stripe payment");
  const invoiceId = stripeId(invoices.data[0]?.invoice);
  if (!invoiceId) return "no_linked_invoice";
  const invoice = licenses ? await client.invoices.retrieve(invoiceId) : undefined;
  if (
    invoice &&
    (await syncLicense(options, customer, stripeId(invoice.parent?.subscription_details?.subscription)))
  )
    return;
  if (!wallet || !options.subscriptions) return "subscriptions_disabled";
  return apply(
    "stripe:" + invoiceId,
    async () => !!(await paidPeriod(options, invoice ?? (await client.invoices.retrieve(invoiceId)))),
  );
}
