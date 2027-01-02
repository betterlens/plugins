import type Stripe from "stripe";
import type { Plan, Settings } from "../../catalog.js";
import type { Services, StripeConfig } from "../../plugin.js";
import { checkout, webSession } from "./checkout.js";
import { customerFor, subscription } from "./subscription.js";
import { webhook } from "./webhook.js";

export type StripeOptions<P extends string> = StripeConfig & Services<P> & { client: Stripe };

function isStripe(client: StripeConfig["client"]): client is Stripe {
  return (
    !!client?.customers &&
    !!client.subscriptions &&
    !!client.checkout &&
    !!client.webhooks &&
    "constructEventAsync" in client.webhooks
  );
}

export function stripe<C extends Settings>(config: StripeConfig, services: Services<Plan<C>>) {
  const { client, webhookSecret, returnUrl, livemode } = config;
  if (
    !isStripe(client) ||
    !webhookSecret ||
    typeof livemode !== "boolean" ||
    (config.allowPromotionCodes !== undefined && typeof config.allowPromotionCodes !== "boolean") ||
    !/^https?:$/.test(new URL(returnUrl).protocol)
  )
    throw new Error("Invalid Stripe settings");
  const options = { ...config, ...services, client };

  async function refresh(userId: string, beforeCheckout = false) {
    const customer = await customerFor(services.database(), userId);
    if (!customer) return;
    const result = await services.subscriptions!.sync(
      userId,
      "stripe",
      (currentId) => subscription(options, customer, currentId),
      { checking: beforeCheckout },
    );
    return result?.verified;
  }
  return {
    refresh,
    webSession: webSession(options),
    async read(userId: string) {
      const customer = await customerFor(services.database(), userId);
      if (!customer) throw new Error("Missing Stripe customer during handoff");
      return subscription(options, customer, null);
    },
    endpoints: { ...checkout<C>(options), stripeWebhook: webhook(options) },
  };
}
