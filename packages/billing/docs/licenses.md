# Recurring device licenses

Each Stripe subscription buys one license for one device. An account can buy several copies of the same license and keep a separate SaaS plan. Only the SaaS plan affects the account's plan and credit allowance.

## Server setup

Set a recurring Stripe price in [billing.toml](../examples/licenses.toml). The price determines the renewal interval, for example monthly, quarterly or yearly. Use distinct Stripe products for separate offers. A subscription and a license may share a catalog name.

~~~toml
[licenses.pro]
stripe = { product = "prod_license_pro", price = "price_pro_annual" }
~~~

Add a dedicated Ed25519 signing key in PEM format. Keep the private key on the server and bundle only the public key in the desktop app. The product identifies the application in the certificate.

~~~ts
import { billing } from "@betterlens/billing";
import { betterAuth } from "better-auth";
import catalog from "./billing.toml";
import { database } from "./database.js";
import { stripe } from "./stripe.js";

export const payments = billing({
  catalog,
  providers: { stripe },
  licenses: { product: "desktop-app", privateKey: Bun.env.LICENSE_PRIVATE_KEY! },
});
export const auth = betterAuth({ database, plugins: [payments] });
~~~

Apply [Better Auth migrations](providers.md#database), register the [Stripe webhook](providers.md#stripe-webhook) and enable the Stripe customer portal for managing subscriptions. The plugin uses `billingLicenses`. Previous one-time payments and account certificates have no migration or compatibility path in this version.

## Buy and manage

Use the signed-in Better Auth session for these requests.

| Action | Request |
| --- | --- |
| Buy another copy | `POST /api/auth/stripe/checkout` with `{ "license": "pro" }` |
| List this account's licenses | `GET /api/auth/licenses/list` |
| Manage billing | `POST /api/auth/stripe/portal` with `{}` |

Redirect the browser to the returned `url` for checkout or the portal. A new purchase creates a separate subscription. Stripe renews existing subscriptions automatically. A repeated open checkout returns the same link. If checkout recovery reports `409 LICENSE_CHECKOUT_COMPLETED`, reload the list before offering another purchase.

Use `client.licenses.list()` in the web account page or `await payments.licenses.list(userId)` on a trusted server. The list returns `items` and an optional `next` cursor. Pass it as `?after=...` for the next 50 entries. Each entry contains an ID, license name, status, expiry, cancellation flag, activation flag, optional device name and the code while active. Display the code privately to its owner. The plugin sends no email.

The plugin encrypts codes with Better Auth's secret configuration and indexes a hash for activation. Preserve the decryption keys when rotating secrets. Keep codes, fingerprints and certificates out of logs. The read-only connector shares only license IDs, names, statuses and expiries with the dashboard.

## Activate and refresh

The desktop app sends a public `POST /api/auth/licenses/activate` over HTTPS. The code authorizes the request. The app supplies a stable fingerprint as 64 lowercase hex characters and an optional device label.

~~~json
{
  "code": "example0123456789abcdefghijklmno",
  "fingerprint": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "deviceName": "Laptop"
}
~~~

The first successful request binds the fingerprint. Repeating the request on the same device returns a new signed `{ token }` for the current paid period. A different fingerprint, invalid code or inactive license returns HTTP 403. Each plugin instance accepts up to 100 activation attempts per rolling minute with four in flight. Excess requests receive HTTP 429 before a license lookup. The Better Auth rate-limit rule allows ten attempts per IP per minute. Enable rate limiting and configure trusted proxy headers in the host.

## Offline verification

~~~ts
import { verifyLicense } from "@betterlens/billing";

const license = await verifyLicense(token, {
  publicKey: pinnedPublicKey,
  product: "desktop-app",
  fingerprint: localFingerprint,
});
~~~

Verification checks the Ed25519 signature, certificate type, product, device fingerprint and expiry. The subject is the license ID. Check the returned `license` name before granting edition-specific features. A client-supplied fingerprint provides basic copy protection and can be spoofed.

Renewal keeps the code and fingerprint. Repeat activation after payment to refresh the offline certificate. Scheduled cancellation caps expiry at the earlier of the cancellation date and the paid period end. A full refund of the current invoice or an inactive subscription blocks new certificates. An existing offline certificate remains usable until its signed expiry.

The supported purchase is a single recurring item of quantity one, with a positive charge for the license after discounts, a paid invoice and one successful Stripe payment intent. Trials, unpaid invoices and zero-cost periods do not issue certificates.

[Back to setup](../README.md)
