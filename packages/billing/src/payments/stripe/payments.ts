import type { DBAdapter } from "better-auth";
import type Stripe from "stripe";
import { amount } from "../../credits/schema.js";
import { receiptOwner } from "../../credits/payments.js";
import type { StripeOptions } from "./index.js";
import { stripeId, periodId, subscription, userFor } from "./subscription.js";

// The invoice proves payment. It never determines access.
async function paidPeriod<P extends string>(
  { client, subscriptions, catalog }: StripeOptions<P>,
  invoice: Stripe.Invoice,
) {
  if (invoice.status !== "paid" || !(invoice.amount_paid > 0)) return;
  const sub = stripeId(invoice.parent?.subscription_details?.subscription);
  // Standalone invoices have a null parent. Older webhook formats omit the field.
  if (invoice.parent === undefined || (!sub && invoice.billing_reason?.startsWith("subscription")))
    throw new Error("Missing Stripe invoice parent. Check the webhook API version");
  if (!sub) return;
  const lines = invoice.lines.has_more
    ? client.invoices.listLineItems(invoice.id, { limit: 100 })
    : invoice.lines.data;
  let paid;
  for await (const line of lines) {
    const details = line.parent?.subscription_item_details;
    if (line.parent === undefined || (line.parent?.type === "subscription_item_details" && !details))
      throw new Error("Missing Stripe invoice line parent");
    if (!details || details.proration) continue;
    const product = line.pricing?.price_details?.product;
    if (!details.subscription_item || details.proration !== false || !product)
      throw new Error("Incomplete Stripe subscription line");
    if (details.subscription && details.subscription !== sub) throw new Error("Stripe invoice mismatch");
    const plan = catalog.stripe.products[product];
    const discount = line.discount_amounts?.reduce((sum, d) => sum + d.amount, 0) ?? 0;
    if (!plan || !subscriptions?.hasCredits(plan) || !(line.amount > discount)) continue;
    if (paid) throw new Error("Ambiguous Stripe invoice");
    paid = { id: periodId(sub, line.period.start), paidPlan: plan, reference: "stripe:" + invoice.id };
  }
  return paid;
}

export async function grantInvoice<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  invoice: Stripe.Invoice,
) {
  const payment = await paidPeriod(options, invoice);
  if (!payment) return;
  const { userId, customer } = await userFor(db, stripeId(invoice.customer));
  await options.subscriptions!.sync(
    userId,
    "stripe",
    (currentId) => subscription(options, customer, currentId),
    {
      payment,
    },
  );
}

/* One verified line item determines the effect of a one-time checkout. */
async function oneTimeItem<P extends string>(
  { client, catalog }: StripeOptions<P>,
  sessionId: string,
  expanded?: Stripe.Checkout.Session["line_items"],
) {
  if (!catalog.hasPacks && !catalog.licenseNames.length) return;
  const items = expanded ?? (await client.checkout.sessions.listLineItems(sessionId, { limit: 2 }));
  const item = items.data[0];
  const product = stripeId(item?.price?.product);
  if (!product || !item) throw new Error("Missing Stripe checkout product");
  const offer = catalog.stripe.entries.find((e) => e.product === product && e.kind !== "subscription");
  if (!offer) return;
  if (items.has_more || items.data.length !== 1) throw new Error("Expected one Stripe item");
  const quantity = amount(item.quantity ?? 0);
  if (offer.kind === "license" && quantity !== 1) throw new Error("Expected one license");
  return { ...offer, quantity };
}

/* A retry can recover a paid license whose webhook never arrived. Use the original
 * charge date and the same receipt key, so late delivery cannot extend it twice. */
export async function recoverLicense<P extends string>(
  options: StripeOptions<P>,
  session: Stripe.Checkout.Session,
  customer: string | null,
) {
  const intent = session.payment_intent;
  const charge = intent && typeof intent !== "string" && intent.latest_charge;
  if (
    !customer ||
    stripeId(session.customer) !== customer ||
    !charge ||
    typeof charge === "string" ||
    charge.status !== "succeeded" ||
    charge.amount_captured <= 0 ||
    charge.amount_captured !== session.amount_total ||
    typeof charge.refunded !== "boolean" ||
    !Number.isFinite(charge.created) ||
    charge.created <= 0
  )
    throw new Error("Unconfirmed Stripe license payment");

  const item = await oneTimeItem(options, session.id, session.line_items);
  if (item?.kind !== "license") throw new Error("Expected a mapped license");
  const { userId } = await userFor(options.database(), customer);
  const reference = "stripe:" + session.id;
  const { record } = options.licenses!;
  if (charge.refunded) await record(userId, reference, item.name, { refunded: true, adjustedAt: new Date() });
  await record(userId, reference, item.name, { paidAt: new Date(charge.created * 1000) });
}

export async function grantPurchase<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  session: Stripe.Checkout.Session,
  paidAt: Date,
) {
  if (session.mode !== "payment" || session.payment_status !== "paid" || (session.amount_total ?? 0) <= 0)
    return;
  if (!Number.isFinite(+paidAt)) throw new Error("Invalid payment date");
  const item = await oneTimeItem(options, session.id);
  if (!item) return;
  const { userId } = await userFor(db, stripeId(session.customer));
  const reference = "stripe:" + session.id;
  if (item.kind === "license") {
    await options.licenses!.record(userId, reference, item.name, { paidAt });
    await options.checkout.closeWeb(session.id);
    return;
  }
  const pack = options.catalog.stripe.topUps[item.product]!;
  await options.wallet!.commands.purchase(userId, reference, item.quantity * pack.credits, {
    packId: item.name,
    quantity: item.quantity,
    purchasedAt: paidAt,
  });
}

export async function syncRefund<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  chargeId?: string,
) {
  const { client, wallet, licenses } = options;
  if (!chargeId) return;
  // A failed or canceled refund can reduce the cumulative total again.
  const adjustedAt = Date.now();
  const charge = await client.charges.retrieve(chargeId);
  const customer = stripeId(charge.customer);
  const intent = stripeId(charge.payment_intent);
  if (!customer || !intent) return;
  const adjustment = { paymentAmount: charge.amount, refundAmount: charge.amount_refunded, adjustedAt };

  async function apply(reference: string, isCreditPayment: () => Promise<boolean>) {
    const change = { ...adjustment, reference };
    let owner = await receiptOwner(db, change);
    // Previous purchases stay refundable even if the price was removed from the catalog.
    if (owner === undefined) {
      if (!(await isCreditPayment())) return;
      owner = (await userFor(db, customer)).userId;
    }
    if (owner) await wallet!.commands.refund(owner, change);
  }

  const sessions = await client.checkout.sessions.list({ payment_intent: intent, limit: 2 });
  if (sessions.data.length > 1) throw new Error("Ambiguous Stripe checkout");
  const session = sessions.data[0];
  if (session?.mode === "payment") {
    if (stripeId(session.customer) !== customer) throw new Error("Stripe customer mismatch");
    const reference = "stripe:" + session.id;
    const stored =
      licenses &&
      (await db.findOne<{ userId: string | null; license: string }>({
        model: "billingLicensePayments",
        where: [{ field: "reference", value: reference }],
      }));
    const item = licenses && !stored ? await oneTimeItem(options, session.id) : undefined;
    const name = stored?.license ?? (item?.kind === "license" ? item.name : undefined);
    if (licenses && name) {
      const owner = stored ? stored.userId : (await userFor(db, customer)).userId;
      if (owner)
        await licenses.record(owner, reference, name, {
          refunded: charge.amount_refunded >= charge.amount,
          adjustedAt: new Date(adjustedAt),
        });
    } else if (wallet) {
      await apply(
        reference,
        async () => (licenses ? item : await oneTimeItem(options, session.id))?.kind === "pack",
      );
    }
    return;
  }
  if (!wallet || !options.subscriptions) return;
  const invoices = await client.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: intent },
    status: "paid",
    limit: 2,
  });
  if (invoices.data.length > 1) throw new Error("Ambiguous Stripe payment");
  const invoiceId = stripeId(invoices.data[0]?.invoice);
  if (invoiceId)
    await apply("stripe:" + invoiceId, async () => {
      const invoice = await client.invoices.retrieve(invoiceId);
      return !!(await paidPeriod(options, invoice));
    });
}
