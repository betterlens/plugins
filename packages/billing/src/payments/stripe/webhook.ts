import { trackWebhook, type Outcome } from "../events.js";
import type { DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import type Stripe from "stripe";
import type { StripeOptions } from "./index.js";
import { syncLicense } from "./licenses.js";
import { grantInvoice, grantPurchase, syncRefund } from "./payments.js";
import { stripeId, subscription, userFor } from "./subscription.js";

async function handle<P extends string>(
  db: DBAdapter,
  options: StripeOptions<P>,
  event: Stripe.Event,
): Promise<Outcome> {
  const { subscriptions, wallet, licenses } = options;
  switch (event.type) {
    // Access follows the customer's current subscription, including pauses and cancellations.
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const sub = event.data.object;
      if (await syncLicense(options, stripeId(sub.customer), sub.id)) return;
      if (!subscriptions) return "subscriptions_disabled";
      const { userId, customer } = await userFor(db, stripeId(event.data.object.customer));
      return subscriptions.sync(userId, "stripe", (currentId) => subscription(options, customer, currentId));
    }

    case "invoice.paid": {
      const invoice = event.data.object;
      if (
        await syncLicense(
          options,
          stripeId(invoice.customer),
          stripeId(invoice.parent?.subscription_details?.subscription),
        )
      )
        return;
      if (subscriptions) return grantInvoice(db, options, event.data.object);
      return "subscriptions_disabled";
    }

    case "checkout.session.expired":
    case "checkout.session.async_payment_failed":
      if (!subscriptions && !licenses) return "checkout_disabled";
      await options.checkout.closeWeb(event.data.object.id);
      return;

    // A licensed subscription closes only its own checkout reservation.
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      if (event.data.object.mode === "subscription") {
        const session = event.data.object;
        if (await syncLicense(options, stripeId(session.customer), stripeId(session.subscription))) {
          await options.checkout.closeWeb(session.id);
          return;
        }
        if (!subscriptions) return "subscriptions_disabled";
        const { userId, customer } = await userFor(db, stripeId(event.data.object.customer));
        return subscriptions.sync(userId, "stripe", (currentId) =>
          subscription(options, customer, currentId),
        );
      }
      if (wallet) return grantPurchase(db, options, event.data.object, new Date(event.created * 1000));
      return "credits_disabled";

    // Refunds and reversals share the charge's cumulative refunded amount.
    case "charge.refunded":
      if (wallet || licenses) return syncRefund(db, options, event.data.object.id);
      return "refunds_disabled";
    case "refund.updated":
    case "refund.failed":
      if (wallet || licenses) return syncRefund(db, options, stripeId(event.data.object.charge));
      return "refunds_disabled";
    default:
      return "unsupported_event";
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
      const object = event.data.object;
      const delivery = {
        provider: "stripe" as const,
        eventId: event.id,
        eventType: event.type,
        environment: event.livemode ? "PRODUCTION" : "SANDBOX",
        customer:
          event.livemode === options.livemode && "customer" in object ? stripeId(object.customer) : undefined,
        payload: { objectId: "id" in object ? object.id : undefined, created: event.created },
      };
      try {
        const result = await trackWebhook(ctx.context, options.now, delivery, async () => {
          if (event.livemode !== options.livemode) return "other_environment";
          return handle(ctx.context.adapter, options, event);
        });
        return ctx.json(result);
      } catch (error) {
        ctx.context.logger.error("Stripe webhook failed", event.id, error);
        throw new APIError("SERVICE_UNAVAILABLE", { message: "Could not apply Stripe event" });
      }
    },
  );
}
