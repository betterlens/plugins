# Account subscriptions

Each account has one effective plan. It starts on `free`. Set `credits = 0` for access alone or a positive monthly allowance for a paid plan. Packs work independently of the plan.

## Read the current plan

~~~ts
const { plan, planExpiresAt, subscriptionSource } =
  await payments.subscriptions.get(userId);
~~~

Use the authenticated user's ID. A signed-in client can call `GET /api/auth/billing/subscription` or `client.billing.subscription()` with the [typed client](providers.md#verify-the-catalog).

| Source | Where to manage the subscription |
| --- | --- |
| `web` | Stripe customer portal |
| `ios` | Apple subscriptions |
| `android` | Google Play subscriptions |
| `null` | The effective plan is `free` and `planExpiresAt` is null |

Plan reads, JWT claims and dashboard views use local data. Once access expires they report `free`. A wallet balance check, reservation or spend can recheck an expired subscription with its provider to recover a missed renewal. If verification fails, permanent credits remain available.

A verified renewal updates access and replaces the monthly allowance immediately, even before the contractual start date. The provider sets the expiry. An effective paid upgrade within the same period adds only the [difference in credits](credits.md#payments-and-refunds). A scheduled plan change grants nothing in advance. See [webhook history](providers.md#webhook-history) for delivery outcomes.

## Web checkout

Send `POST /api/auth/stripe/checkout` with `{ "subscription": "pro" }` and redirect to the returned `url`. To manage an existing subscription, send `POST /api/auth/stripe/portal` with `{}`. Both use the signed-in session.

Stripe can return to your configured URL with a `cancelCheckout` query parameter. Pass its value as `id` to the cancellation endpoint below.

## Mobile checkout

1. Sign in to RevenueCat with the [account identifier](providers.md#revenuecat) for this user.
2. Send `POST /api/auth/billing/begin-checkout` with `{ "platform": "ios" }` or `{ "platform": "android" }`. Save the returned `id`.
3. Only after success, open the selected subscription in the RevenueCat SDK. For a pack, buy directly through the SDK.

## After checkout

Both paths use the signed-in session. Webhooks still apply if the app never returns.

| Outcome | Action |
| --- | --- |
| Subscription purchase completed | Send `POST /api/auth/billing/refresh-subscription` with `{}`, then read the plan again. Monthly credits require a verified payment. |
| User cancelled or payment definitively failed | Send `POST /api/auth/billing/cancel-checkout` with `{ "id": "…" }`. This releases the matching attempt and expires an open Stripe link. |
| Network error or unknown outcome | Leave the reservation in place until the outcome is known. |

Account plans and [device licenses](licenses.md) share a **five-minute checkout reservation** per account. Retries preserve the deadline. The same open web offer can resume its Stripe URL after verification. An abandoned attempt can be replaced after the deadline and a fresh check. Packs skip the reservation.

Before a subscription purchase, billing checks all configured providers. An outage can temporarily block checkout on another platform. Packs and licenses skip this cross-platform check. Licensed subscriptions stay separate from the account plan and do not participate in plan conflicts.

| HTTP 409 code | What to do |
| --- | --- |
| `ALREADY_SUBSCRIBED` | Offer to manage the existing plan on the returned `platform`. Trials count as active. |
| `CHECKOUT_IN_PROGRESS` | Use `platform` and `expiresAt` to show the pending attempt. |
| `EXISTING_SUBSCRIPTION` | Wait for Stripe to resolve a pending payment or suspended subscription. |
| `SUBSCRIPTION_CONFLICT` | Review the overlapping purchases before retrying. |

## Sessions and JWTs

Your app controls Better Auth session renewal, cookie caching and secondary storage. Billing adds no fields to signup or session responses.

- With `customSession` you can include `subscription: await payments.subscriptions.get(user.id)` in your own response.
- With the JWT plugin, set `definePayload: ({ user }) => payments.claims(user)`. Existing tokens retain their original claims. Check both the token expiry and `planExpiresAt`.
- For an explicit provider check on the server, call `await payments.stripe.refresh(userId)` or `await payments.revenuecat.refresh(userId)` for an enabled provider.

## Access and cancellation

| Situation | Stripe | RevenueCat |
| --- | --- | --- |
| Current access | One mapped active or trialing account subscription | Mapped product with the configured entitlement, excluding family sharing |
| Cancellation | Access ends at the earlier of scheduled cancellation and period end | Access lasts through effective expiry |
| Billing issue | Paused or overdue subscriptions lose access but keep their ownership until resolved | A reported grace period can extend access |
| Transfer | No transfer workflow | Refresh both accounts. Spending and receipts stay with the original wallet. |

## Overlapping subscriptions

A store can finish a purchase after the reservation expires. [Google Play renewal delays](https://www.revenuecat.com/docs/customers/google-play-renewal-extensions) can also leave a gap in which Stripe checkout starts. When Play confirms access, billing closes any open Stripe subscription link. If both purchases succeeded, review the charges manually.

Billing keeps the current subscription, flags `subscriptionConflict` and grants one allowance. If several Stripe subscriptions are active with no known owner, billing blocks checkout and waits for one confirmed subscription. It never refunds either purchase automatically.

Once the current provider confirms the subscription ended, billing checks a known competing purchase. One confirmed remaining subscription takes over with its own [paid allowance](credits.md#payments-and-refunds). With none remaining, the user returns to `free`. An ambiguous or failed check blocks another purchase and preserves the conflict.

Look for `subscription_conflict` warnings or `subscription_handoff_failed` errors. Find affected accounts with `"subscriptionConflict" IS NOT NULL` in `billingAccounts`. Resolve the overlap with the providers and refresh the subscription. A verified provider update can also clear the conflict.

[Back to setup](../README.md) · [Provider events](providers.md#stripe-webhook)
