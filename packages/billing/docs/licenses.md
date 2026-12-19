# Annual account licenses

One Stripe payment gives a Better Auth account one calendar year of access. The customer renews explicitly. A license works on its own without a subscription or wallet.

## Set up the server

Copy the [license catalog](../examples/licenses.toml) to `billing.toml`. Replace the sample IDs with your Stripe product and one-time price.

~~~toml
[licenses.pro]
stripe = { product = "prod_license_pro", price = "price_pro_annual" }
~~~

Use the [Stripe settings](providers.md#stripe) from your server. Register the plugin, apply the [database setup](providers.md#database) and configure the [Stripe webhook](providers.md#stripe-webhook).

~~~ts
import { billing } from "@betterlens/billing";
import { betterAuth } from "better-auth";
import catalog from "./billing.toml";
import { database } from "./database.js";
import { stripe } from "./stripe.js";

export const payments = billing({ catalog, providers: { stripe } });
export const auth = betterAuth({ database, plugins: [payments] });
~~~

## Buy, read and renew

Send `POST /api/auth/stripe/checkout` with the signed-in user's session and redirect to the returned `url`.

| Action | JSON body |
| --- | --- |
| Buy a first license or replace an expired one | `{ "license": "pro" }` |
| Renew an active license | `{ "license": "pro", "renew": "2027-12-01T10:00:00.000Z" }` |

Read the current license from the server with `await payments.licenses.get(userId)` or from the signed-in app with `GET /api/auth/licenses/get`. The result is `{ userId, license, expiresAt }` or `null`. Reads use the local database. If you sell multiple licenses, pass the name to `get(userId, "pro")` or use `?license=pro`.

For renewal, send the exact current expiry in UTC using `expiresAt.toISOString()` on the server. If checkout returns `409 LICENSE_CHANGED`, reload the license before offering another purchase.

## Payment and refund rules

- A purchase adds one UTC calendar year from the later of payment or current expiry. A February 29 expiry becomes February 28 in a non-leap year.
- Subscriptions and licenses share a [five-minute checkout reservation](subscriptions.md#after-checkout). A duplicate webhook adds no extra year.
- If the webhook is missing, retrying checkout checks the original Stripe session. A confirmed payment counts once using the charge creation time. An unresolved payment blocks another charge.
- A full refund removes that purchase and recalculates the expiry. A partial refund leaves the license active. A reversal restores only the original payment.

## Offline verification

For offline access, enable signing to the same server registration. Keep the dedicated Ed25519 PEM private key on the server. The `product` below identifies your application in the certificate. It is independent of the Stripe product ID.

~~~ts
export const payments = billing({
  catalog,
  providers: { stripe },
  licenses: { product: "desktop-app", privateKey: Bun.env.LICENSE_PRIVATE_KEY! },
});
~~~

Only active licenses can be signed. The signed-in app requests `GET /api/auth/licenses/certificate` and receives `{ token }`. For multiple licenses, append `?license=pro`. The server equivalent is `await payments.licenses.issue(userId, "pro")`.

In the desktop app, pin the public key and use the expected account ID from the app's sign-in state.

~~~ts
import { verifyLicense } from "@betterlens/billing";

const license = await verifyLicense(token, {
  publicKey: pinnedPublicKey,
  product: "desktop-app",
  userId: expectedUserId,
});
~~~

Verification checks the signed JWT's type (`betterlens-license+jwt`), EdDSA signature, application (`aud`), user (`sub`) and expiry (`exp`). Check the returned `license` name before granting access to a particular edition.

The certificate belongs to an account and can be used on multiple devices. An offline app learns of a refund only when it contacts the server again. A previously issued certificate can remain valid until its expiry.

[Back to setup](../README.md)
