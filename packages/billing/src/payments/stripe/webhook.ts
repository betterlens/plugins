import type { DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import type Stripe from "stripe";
import type { StripeOptions } from "./index.js";
import { grantInvoice, grantPurchase, syncRefund } from "./payments.js";
import { stripeId, subscription, userFor } from "./subscription.js";

async function handle<P extends string>(db: DBAdapter, options: StripeOptions<P>, event: Stripe.Event) {
  const { subscriptions, wallet, licenses } = options;
  switch (event.type) {
    // Access follows the customer's current subscription, including pauses and cancellations.
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      if (!subscriptions) return;
      const { userId, customer } = await userFor(db, stripeId(event.data.object.customer));
      return subscriptions.sync(userId, "stripe", (currentId) => subscription(options, customer, currentId));
    }

    // Only a paid invoice funds a subscription period.
    case "invoice.paid":
      if (subscriptions && wallet) return grantInvoice(db, options, event.data.object);
      return;

    case "checkout.session.expired":
    case "checkout.session.async_payment_failed":
      if (subscriptions || licenses) await options.checkout.closeWeb(event.data.object.id);
      return;

    // Packs and licenses can be paid immediately or asynchronously.
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      if (event.data.object.mode === "subscription") {
        if (!subscriptions) return;
        const { userId, customer } = await userFor(db, stripeId(event.data.object.customer));
        return subscriptions.sync(userId, "stripe", (currentId) =>
          subscription(options, customer, currentId),
        );
      }
      if (wallet || licenses)
        return grantPurchase(db, options, event.data.object, new Date(event.created * 1000));
      return;

    // Refunds and reversals share the charge's cumulative refunded amount.
    case "charge.refunded":
      if (wallet || licenses) return syncRefund(db, options, event.data.object.id);
      return;
    case "refund.updated":
    case "refund.failed":
      if (wallet || licenses) return syncRefund(db, options, stripeId(event.data.object.charge));
      return;
    default:
      return;
  }
}

export function webhook<P extends string>(options: StripeOptions<P>) {
  return createAuthEndpoint(
    "/stripe/webhook",
    {
      method: "POST",
      cloneRequest: true,
      disableBody: true,
    },
    async (ctx) => {
      const signature = ctx.request?.headers.get("stripe-signature");
      if (!ctx.request || !signature) throw new APIError("BAD_REQUEST");
      let event: Stripe.Event;
      try {
        event = await options.client.webhooks.constructEventAsync(
          await ctx.request.text(),
          signature,
          options.webhookSecret,
        );
      } catch {
        throw new APIError("BAD_REQUEST", { message: "Invalid Stripe webhook" });
      }
      if (event.livemode !== options.live) return ctx.json({ ignored: true });
      try {
        await handle(ctx.context.adapter, options, event);
      } catch (error) {
        ctx.context.logger.error("Stripe webhook failed", event.id, error);
        throw new APIError("SERVICE_UNAVAILABLE", { message: "Could not apply Stripe event" });
      }
      return ctx.json({ success: true });
    },
  );
}
