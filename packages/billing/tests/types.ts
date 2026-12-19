import { createAuthClient } from "better-auth/client";
import { InferServerPlugin } from "better-auth/client/plugins";
import type { StripeConfig } from "../src/plugin.js";

import { betterAuth } from "better-auth";
import { billing } from "../src/index.js";
export function checkOptions() {
  // @ts-expect-error No empty registrations.
  billing({});
  // @ts-expect-error Use named plans with an allowance.
  billing({ plans: { free: 0 } });
  // @ts-expect-error Provider configuration needs a plan catalog.
  billing({ credits: {}, stripe: {} });
}

export function checkConsumerTypes() {
  const plugin = billing({
    catalog: { subscriptions: { pro: { credits: 0, revenuecat: { ios: "monthly", android: "monthly" } } } },
    providers: {
      revenuecat: {
        webhookToken: "test-only-12345678901234567890123456",
        environment: "SANDBOX",
        apiKey: "test",
        entitlement: "paid",
      },
    },
  });
  const auth = betterAuth({ plugins: [plugin] });
  const client = createAuthClient({ plugins: [InferServerPlugin<typeof auth, "betterlens-billing">()] });
  // @ts-expect-error Billing leaves the Better Auth profile untouched.
  void client.$Infer.Session.user.plan;
  // @ts-expect-error An access-only subscription has no wallet.
  client.credits.balance();
  // @ts-expect-error Mobile-only apps have no Stripe routes.
  client.stripe.portal();
  const serverPlan = async (id: string): Promise<"free" | "pro"> => (await plugin.subscriptions.get(id)).plan;
  const clientPlan = async () => (await client.billing.subscription()).data?.plan;
  return { serverPlan, clientPlan };
}

export function typedCheckout(stripe: StripeConfig) {
  // @ts-expect-error A price alone cannot identify the purchased product.
  billing({ catalog: { licenses: { pro: { stripe: "price_year" } } }, providers: { stripe } });
  // @ts-expect-error The catalog references a mobile provider that was not configured.
  billing({
    catalog: {
      packs: {
        small: {
          credits: 10,
          stripe: { product: "prod_p", price: "p" },
          revenuecat: { ios: "m", android: "m" },
        },
      },
    },
    providers: { stripe },
  });
  const plugin = billing({
    catalog: { licenses: { pro: { stripe: { product: "prod_year", price: "year" } } } },
    licenses: { product: "test", privateKey: "test" },
    providers: { stripe },
  });
  const auth = betterAuth({ plugins: [plugin] });
  const client = createAuthClient({ plugins: [InferServerPlugin<typeof auth, "betterlens-billing">()] });
  // @ts-expect-error A license-only app has no subscription plan.
  void client.$Infer.Session.user.plan;
  client.stripe.checkout({ license: "pro" });
  client.licenses.list();
  client.licenses.activate({ code: "code", fingerprint: "hash" });
  // @ts-expect-error Activation always needs a fingerprint.
  client.licenses.activate({ code: "code" });
  // @ts-expect-error A license-only app has no wallet.
  client.credits.balance();
  // @ts-expect-error A license-only app has no subscription checkout.
  client.billing.beginCheckout({ platform: "ios" });
  // @ts-expect-error A license-only app has no subscriptions.
  client.billing.refreshSubscription();
  // @ts-expect-error This application has no credit pack.
  client.stripe.checkout({ pack: "small" });
  // @ts-expect-error Not a declared license.
  client.stripe.checkout({ license: "gold" });
}

export function typedSubscriptions(stripe: StripeConfig) {
  const plugin = billing({
    catalog: {
      subscriptions: { pro: { credits: 100, stripe: { product: "prod_month", price: "month" } } },
      licenses: { pro: { stripe: { product: "prod_year", price: "year" } } },
    },
    licenses: { product: "test", privateKey: "test" },
    providers: { stripe },
  });
  const auth = betterAuth({ plugins: [plugin] });
  const client = createAuthClient({ plugins: [InferServerPlugin<typeof auth, "betterlens-billing">()] });
  plugin.credits.balance("id");
  plugin.licenses.list("id");
  client.licenses.list();
  client.credits.balance();
  client.billing.refreshSubscription();
  // @ts-expect-error Stripe-only apps have no native checkout.
  client.billing.beginCheckout({ platform: "ios" });
}
