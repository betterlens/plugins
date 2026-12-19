# @betterlens/billing

A Better Auth plugin for monthly subscriptions, permanent credit packs and annual account licenses. Billing stores purchases in your database. Your app decides what each user can do.

| What you sell | Start here |
| --- | --- |
| Monthly plans and credit packs on web and mobile | [Subscription catalog](examples/subscriptions.toml) and the example below |
| Annual account licenses | [License catalog](examples/licenses.toml) and [license checkout](docs/licenses.md) |
| Desktop licenses with offline verification | Use the same license catalog and enable [signed certificates](docs/licenses.md#offline-verification) |
| Credits managed by your own backend | [Standalone wallet](docs/credits.md#standalone-wallet) |

## 1. Install

Use Bun and Better Auth 1.7.30 with the built-in transactional SQLite or PostgreSQL (`pg.Pool`) adapter.

~~~sh
bun add @betterlens/billing stripe@23
~~~

Install `stripe@23` only for web payments. [Provider setup](docs/providers.md) covers Stripe-only and mobile-only apps.

## 2. Define your offers

Save this as `billing.toml` and replace the example IDs. Pro grants 100 credits each paid month. Users on the default `free` plan can also buy the 50-credit pack.

~~~toml
[subscriptions.pro]
credits = 100
stripe = { product = "prod_pro", price = "price_pro_monthly" }
revenuecat = { ios = "pro_monthly", android = "pro:monthly" }

[packs.small]
credits = 50
stripe = { product = "prod_credits_50", price = "price_credits_50" }
revenuecat = { ios = "credits_50", android = "credits_50" }
~~~

## 3. Register billing on the server

In `auth.ts`, use your existing database and keep any other Better Auth plugins. This example uses Stripe test mode and the RevenueCat sandbox.

~~~ts
import { billing } from "@betterlens/billing";
import { betterAuth } from "better-auth";
import Stripe from "stripe";
import catalog from "./billing.toml";
import { database } from "./database.js";

export const payments = billing({
  catalog,
  providers: {
    stripe: {
      client: new Stripe(Bun.env.STRIPE_SECRET_KEY!),
      webhookSecret: Bun.env.STRIPE_WEBHOOK_SECRET!,
      live: false,
      returnUrl: "http://localhost:3000/account",
    },
    revenuecat: {
      entitlement: "paid",
      environment: "SANDBOX",
      apiKey: Bun.env.REVENUECAT_API_KEY!,
      webhookToken: Bun.env.REVENUECAT_WEBHOOK_TOKEN!,
    },
  },
});

export const auth = betterAuth({ database, plugins: [payments] });
~~~

In RevenueCat, link both monthly products to the `paid` entitlement. Keep packs separate. Use the Better Auth user ID as the mobile SDK's app user ID.

## 4. Prepare the database and webhooks

Run Better Auth migrations with billing registered. For SQLite, enable foreign keys on every connection first (`db.exec("PRAGMA foreign_keys = ON")`). Billing adds [its own tables](docs/providers.md#database) and leaves Better Auth profiles and sessions unchanged.

Register these POST endpoints with the providers. Follow the links for the events to enable.

| Provider | Endpoint | Authentication |
| --- | --- | --- |
| [Stripe](docs/providers.md#stripe-webhook) | `/api/auth/stripe/webhook` | Stripe signing secret |
| [RevenueCat](docs/providers.md#revenuecat-webhook) | `/api/auth/revenuecat/webhook` | `Authorization: Bearer <webhookToken>` |

Use a random RevenueCat webhook token of at least 32 printable ASCII characters without spaces. [Verify the catalog](docs/providers.md#verify-the-catalog) with `bun run billing-verify billing.toml --types` to check provider IDs and generate TypeScript types.

## 5. Start checkout and read the result

On the web, use the [typed Better Auth client](docs/providers.md#verify-the-catalog) from a signed-in user's checkout button.

~~~ts
const { data, error } = await client.stripe.checkout({ subscription: "pro" });
if (error) throw new Error(error.message);
window.location.assign(data.url);
~~~

For a pack, pass `{ pack: "small" }` instead. On mobile, [reserve the subscription checkout](docs/subscriptions.md#mobile-checkout) before opening the store.

After a subscription purchase, call `POST /api/auth/billing/refresh-subscription`. Read the verified result on the server using the session user ID.

~~~ts
import { auth, payments } from "./auth.js";

export async function account(headers: Headers) {
  const session = await auth.api.getSession({ headers });
  if (!session) return null;

  const userId = session.user.id;
  const { available } = await payments.credits.balance(userId);
  const { plan } = await payments.subscriptions.get(userId);
  return { plan, available };
}
~~~

With a paid Pro subscription and one pack, this returns `{ plan: "pro", available: 150 }` before any spending. Unused pack credits stay available when the subscription ends.

## Guides

- [Subscriptions](docs/subscriptions.md) covers checkout, plan access, JWTs and conflicting purchases.
- [Credits](docs/credits.md) covers spending, reservations, retries and refunds.
- [Licenses](docs/licenses.md) covers annual purchases, renewal and offline verification.
- [Providers](docs/providers.md) covers setup, price changes, webhooks and database tables.
