import type Stripe from "stripe";
import type { StripeOptions } from "./index.js";
import { licenseOffer, positiveLine, stripeId, subscriptionExpiry, userFor } from "./subscription.js";

/* Stripe keeps a paid invoice marked paid even after a refund. Check the charge
 * for the current period so a late refund cannot revoke a later renewal. */
async function refunded(client: Stripe, invoice: Stripe.Invoice) {
  const payments = await client.invoicePayments.list({
    invoice: invoice.id,
    status: "paid",
    limit: 2,
    expand: ["data.payment.payment_intent.latest_charge"],
  });
  const entry = payments.data[0];
  const intent = entry?.payment.payment_intent;
  const charge = intent && typeof intent !== "string" && intent.latest_charge;
  if (
    !entry ||
    payments.has_more ||
    payments.data.length !== 1 ||
    stripeId(entry.invoice) !== invoice.id ||
    !charge ||
    typeof charge === "string" ||
    charge.status !== "succeeded" ||
    stripeId(charge.customer) !== stripeId(invoice.customer) ||
    typeof charge.refunded !== "boolean"
  )
    throw new Error("Unconfirmed Stripe license payment");
  return charge.refunded;
}

/* Checkout, invoice, refund and subscription events all reconcile the same row.
 * The current subscription determines the period, never the webhook timestamp. */
export async function syncLicense<P extends string>(
  options: StripeOptions<P>,
  customer: string | undefined,
  id: string | undefined,
) {
  const { licenses, client, catalog, livemode } = options;
  if (!licenses || !id) return false;
  const owner = await userFor(options.database(), customer);
  return licenses.sync(owner.userId, id, async () => {
    const sub = await client.subscriptions.retrieve(id, { expand: ["latest_invoice"] });
    if (sub.id !== id || sub.livemode !== livemode || stripeId(sub.customer) !== owner.customer)
      throw new Error("Unexpected license subscription");
    const offer = licenseOffer(sub, catalog);
    if (!offer) return null;
    const item = sub.items.data[0]!;

    let status: string = sub.status;
    if (status === "active") {
      const invoice = sub.latest_invoice;
      if (
        !invoice ||
        typeof invoice === "string" ||
        stripeId(invoice.customer) !== owner.customer ||
        stripeId(invoice.parent?.subscription_details?.subscription) !== id ||
        invoice.livemode !== livemode
      )
        throw new Error("Unexpected Stripe license invoice");
      const coversPeriod = invoice.lines.data.some((line) => {
        const details = line.parent?.subscription_item_details;
        return (
          details?.subscription_item === item.id &&
          details.proration === false &&
          positiveLine(line) &&
          line.pricing?.price_details?.product === offer.product &&
          line.period.start === item.current_period_start &&
          line.period.end >= item.current_period_end
        );
      });
      if (invoice.status !== "paid" || !(invoice.amount_paid > 0) || !coversPeriod) status = "unpaid";
      else if (await refunded(client, invoice)) status = "refunded";
    }
    return {
      license: offer.name,
      status,
      expiresAt: subscriptionExpiry(sub, item),
      cancelAtPeriodEnd: sub.cancel_at_period_end || sub.cancel_at != null,
    };
  });
}
