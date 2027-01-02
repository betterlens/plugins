# Stripe and RevenueCat

[The setup example](../README.md) uses Stripe for web payments and RevenueCat for mobile purchases. Register one billing plugin per Better Auth instance. Keep provider secrets on the server.

## Choose your providers

| Setup | SDK | Catalog |
| --- | --- | --- |
| Web | `providers: { stripe }` | Include `stripe` on every offer. |
| Mobile | `providers: { revenuecat }` | Include `revenuecat` on every subscription and pack. Omit licenses and Stripe. |
| Web and mobile | `providers: { stripe, revenuecat }` | Include both on every subscription and pack. Licenses use Stripe only. |

The [subscription catalog](../examples/subscriptions.toml) uses both providers. To use one provider, remove the other mapping from each offer and from `providers`. The plugin checks this locally at startup. The [verification command](#verify-the-catalog) checks the IDs with each provider.

## Stripe

Install `stripe@23` and create `stripe.ts` on the server. Use test credentials with `livemode: false`. For production, switch to live credentials, the live endpoint's signing secret, `livemode: true` and your deployed return URL.

~~~ts
import Stripe from "stripe";

export const stripe = {
  client: new Stripe(Bun.env.STRIPE_SECRET_KEY!),
  webhookSecret: Bun.env.STRIPE_WEBHOOK_SECRET!,
  livemode: false,
  returnUrl: "http://localhost:3000/account",
};
~~~

To accept [Stripe promotion codes](https://docs.stripe.com/billing/subscriptions/coupons), set `allowPromotionCodes: true` in the Stripe config above. The default is `false`. This applies only to account subscriptions. Packs and device licenses require a payment.

When a discount brings the total to zero, Checkout skips card collection. An active subscription grants access, but a fully discounted invoice adds no credits. For ongoing free access, choose a coupon with duration `forever`. If a discount expires, the customer may need to add a payment method before renewal.

Assign one unique product and one current price to each offer. Use recurring prices for account plans and device licenses. Plans with credit allowances require monthly prices. Use one-time prices for packs. Configure the hosted customer portal if customers manage subscriptions on the web.

Stripe Checkout links the customer to the signed-in account on first use. Send `POST /api/auth/stripe/checkout` with one of these bodies. Redirect the browser to the returned `url`.

| Purchase | Body |
| --- | --- |
| [Subscription](subscriptions.md#web-checkout) | `{ "subscription": "pro" }` |
| [Pack](credits.md) | `{ "pack": "small", "quantity": 2 }`. Quantity defaults to one. |
| [License](licenses.md#buy-and-manage) | `{ "license": "pro" }` |

## RevenueCat

Use this configuration on the server. For production, set `environment` to `"PRODUCTION"` and use the matching credentials and products.

~~~ts
export const revenuecat = {
  entitlement: "paid",
  environment: "SANDBOX",
  apiKey: Bun.env.REVENUECAT_API_KEY!,
  webhookToken: Bun.env.REVENUECAT_WEBHOOK_TOKEN!,
} as const;
~~~

- **Identity** — Set the mobile SDK's app user ID to the Better Auth user ID. If you configure `userPrefix: "app:"` on the server, use `app:` followed by the user ID in the SDK too.
- **Subscriptions** — Attach every monthly product to the configured [entitlement](https://www.revenuecat.com/docs/getting-started/entitlements). The catalog identifies the exact plan. A shared entitlement alone cannot prevent overlapping charges.
- **Packs** — Configure consumables outside the subscription entitlement. For a pack-only catalog, omit `entitlement`.
- **iOS** — Use the App Store product ID. Put mutually exclusive plans in [one subscription group](https://developer.apple.com/app-store/subscriptions/). [Introductory upgrades](https://www.revenuecat.com/docs/subscription-guidance/managing-subscriptions) can temporarily overlap.
- **Android** — For a subscription, include the [base plan](https://developer.android.com/google/play/billing/subscriptions) in the ID, such as `pro:monthly`. For a pack, use the product ID. Configure [subscription replacement](https://www.revenuecat.com/docs/tools/paywalls/creating-paywalls/product-changes) when switching products.

With `environment: "PRODUCTION"`, a verified App Store sandbox subscription can provide test access when there is no protected live plan. It grants no paid allowance or packs. Test the full purchase and credit flow against a separate `SANDBOX` configuration.

Each mobile offer requires both `ios` and `android`. IDs must be unique within each store. Follow the [mobile checkout flow](subscriptions.md#mobile-checkout) before starting a subscription.

## Change a price

| Change | What to update |
| --- | --- |
| Charge new web customers €15 instead of €10 | Create a price on the same Stripe product. Replace only `stripe.price`. Existing subscribers can renew at €10 and delayed purchases still resolve by product. |
| Increase a mobile price | Change the price in the store. Keep the same iOS product and Android subscription and base plan IDs. The TOML stays the same. |
| Sell a different allowance or pack size | Give the new offer its own product IDs. Keep the original mapping while it can renew or receive delayed payments. |

All prices for a product grant the same configured rights. The plugin never migrates subscribers between prices.

## Verify the catalog

Run this in the consuming app after setting the variables for the providers in use. The command makes read-only requests.

~~~sh
bun run billing-verify billing.toml --types
~~~

| Provider | Required variables | Checks |
| --- | --- | --- |
| Stripe | `STRIPE_SECRET_KEY` and `BILLING_MODE` (`test` or `live`) | Price is active, matches the product and mode, and has the expected billing frequency. |
| RevenueCat | `REVENUECAT_PROJECT_ID`, a read-only V2 `REVENUECAT_VERIFICATION_KEY` and, for subscriptions, `REVENUECAT_ENTITLEMENT` | Store IDs, product types, monthly duration and entitlement membership. Use the subscriber API key at runtime. |

`--types` writes `billing.d.toml.ts` beside `billing.toml`. Enable `allowArbitraryExtensions` in TypeScript and regenerate after catalog changes. For a TypeScript catalog, use `as const` to preserve plan names and credit amounts.

To infer browser methods from your server configuration, register the billing plugin type on your Better Auth client.

~~~ts
import { createAuthClient } from "better-auth/client";
import { InferServerPlugin } from "better-auth/client/plugins";
import type { auth } from "./auth.js";

export const client = createAuthClient({
  plugins: [InferServerPlugin<typeof auth, "betterlens-billing">()],
});
~~~

## Stripe webhook

Send signed events to `POST /api/auth/stripe/webhook`. Configure the events for the features you sell. The wallet expects one payment intent per invoice or pack.

| Feature | Events | Effect |
| --- | --- | --- |
| Subscriptions and licenses | `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed` | Read the customer's current subscriptions, including when a notification concerns an older one. |
| Checkout | `checkout.session.completed`, `checkout.session.async_payment_succeeded` | Refresh the plan or license, or grant a paid pack once per session. |
| Subscription and license reservations | `checkout.session.expired`, `checkout.session.async_payment_failed` | Release the matching reservation. |
| Monthly credits and licenses | `invoice.paid` | Apply a paid cycle, a positive adjustment for a paid plan change on a subscription update, or a license payment. |
| Refunds and reversals | `charge.refunded`, `refund.updated`, `refund.failed` | Adjust the original credit payment or recheck the current license invoice. |

Monthly credits and device licenses require [invoice parent details](https://docs.stripe.com/changelog/basil/2025-03-31/adds-new-parent-field-to-invoicing-objects) and [line pricing](https://docs.stripe.com/changelog/basil/2025-03-31/invoice-pricing-configurations) from API version `2025-03-31.basil` or later. A paid subscription invoice missing these details returns HTTP 503. Check the endpoint version and confirm the plugin receives a corrected invoice. Repeated deliveries grant credits once.

## RevenueCat webhook

Send events to `POST /api/auth/revenuecat/webhook` with `Authorization: Bearer <webhookToken>`. Use a random token of at least 32 printable ASCII characters without spaces, distinct from the [credits service token](credits.md#separate-backend).

| Events | Effect |
| --- | --- |
| `INITIAL_PURCHASE`, `RENEWAL` | Record the verified purchase and its effective dates. The allowance becomes available when the period starts. |
| `EXPIRATION`, `BILLING_ISSUE`, `PRODUCT_CHANGE`, `UNCANCELLATION`, `SUBSCRIPTION_PAUSED`, `SUBSCRIPTION_EXTENDED`, `TEMPORARY_ENTITLEMENT_GRANT` | Refresh the entitlement. Access uses the earlier entitlement or subscription expiry, extended by grace when applicable. |
| `NON_RENEWING_PURCHASE` | Credit paid packs. Free packs are ignored. An unknown price requires payment confirmation and redelivery. |
| `CANCELLATION`, `REFUND_REVERSED` | Ordinary cancellation refreshes access. A customer support cancellation, negative price or subscriber refund timestamp indicates a full refund. Billing does not infer a partial amount. |
| `TRANSFER` | Refresh both accounts independently. |

## Webhook history

For Stripe and RevenueCat, run Better Auth migrations before deploying the new handlers. Each authenticated delivery attempts to write a separate row in `billingWebhookEvents`. Search by provider and event ID to see retries. The user link is optional and clears on account deletion.

- `processed` means the handler completed.
- `ignored` covers detected duplicates, stale events and events outside the configured environment or supported flow. Read `payload.reason` for the decision, such as `duplicate_payment` or `older_period`.
- `failed` records a processing error code. Temporary verification failures return HTTP 503 for redelivery. Authenticated malformed RevenueCat event objects record a failure. Authentication failures never enter this table.

The log keeps selected transaction identifiers and timing fields. It excludes request headers, customer attributes and raw error messages. Logging failures do not change payment results. Each delivery removes up to 100 rows older than 90 days. Cleanup resumes with the next delivery after an idle period.

## Database

**Breaking schema change.** Use Billing and Connector 0.5 together. For existing 0.3 or 0.4 installations follow the offline conversion in `scripts/README.md` in the plugins repository before rollout. Schema creation alone cannot transfer the old balances, holds and receipts.

Apply Better Auth migrations with billing registered. For SQLite, run `db.exec("PRAGMA foreign_keys = ON")` on every connection before migrations or requests. Check that `PRAGMA foreign_keys` returns 1. The application owns this setting.

| Table | Created for | Contents |
| --- | --- | --- |
| `billingWebhookEvents` | Stripe or RevenueCat | Delivery time, provider, event, result and selected fields |
| `billingAccounts` | All configurations | One account per user, permanent credits, reservations, checkout and provider ownership as applicable |
| `billingPeriods` | Subscriptions or credits | Effective dates, plan, quota, remaining allowance and usage counters |
| `billingUsage` | Credits | Reservations, consumption and releases |
| `billingPayments` | Subscriptions or credits | Payment reference, purchased product, amount, optional period ID and cumulative refund adjustments |
| `billingWelcomeCredits` | Initial credits | Claimed identity hashes |
| `billingLicenses` | Licenses | One row per recurring subscription with status, expiry, encrypted code and optional device binding |

Run migrations again when enabling features that change the schema. Billing never adds columns to `user`.

With foreign keys enforced, deleting a user removes the billing account, licenses, periods and usage. Credit payment receipts retain their references and clear their user ID. Handle any active provider subscriptions as part of your app's account deletion flow.

[Back to setup](../README.md)
