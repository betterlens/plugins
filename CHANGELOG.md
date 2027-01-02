# Changelog

## 0.7.0

- **Billing 0.5.0 and Connector 0.5.0** use a new [database schema](packages/billing/docs/providers.md#database). Verified renewals take effect at their contractual start. Paid plan changes grant a full quota. Reads use local periods. The webhook log retains 90 days of deliveries.
- **Upgrade together.** Follow the [offline conversion guide](scripts/README.md) before serving existing accounts. Standard migrations alone leave balances and receipts in the old tables.

## 0.6.0

- **Billing 0.4.0** counts credits used and billed requests per wallet period. Pass the same `requestId` for operations belonging to one request. Run Better Auth migrations before serving traffic. Counters start at zero on upgrade.
- **Connector 0.4.0** includes these totals in the user billing profile. Use Billing 0.4.0 for projects with credits.

## 0.5.0

- **Billing 0.3.0** accepts verified Apple sandbox subscriptions in production for access only. Test purchases cannot fund credits or displace an active live subscription.
- With `initialCredits`, run Better Auth migrations to add `billingWelcomeCredits`. The opening allowance is granted once per identity and replaced by the first paid period.
- Device licenses use server-side registration. License codes and signing keys have been removed.
- **Connector 0.3.3** includes the opening allowance in credit balances.

## 0.4.1

- **Connector 0.3.2** retries automatically if the app starts before its key is registered. No restart is required.

## 0.4.0

- **Billing 0.2.0** renames the required Stripe setting `live` to `livemode`. Set `providers.stripe.allowPromotionCodes` to `true` to enable codes for account subscriptions and skip card collection when the total is zero. Codes are off by default.

## 0.3.1

- **Connector** rejects unknown options, invalid transports and non-boolean view settings at startup. Only an explicit `transport: "http"` registers HTTP routes. The WebSocket verifier reuses its validation schema across reads.

## 0.3.0

- **Connector** now shares waitlist emails, signup counts and supported billing views automatically when the corresponding plugins are registered. Before upgrading, set `waitlist: false` or `billing: false` to keep those views private. This applies to both transports.

## 0.2.0

- **Connector** opens a WebSocket and accepts signed reads by default. For serverless functions or existing HTTP projects, explicitly set `transport: "http"`. See the [setup guide](packages/connector/README.md).

## 0.1.3

- Release Billing 0.1.3, Connector 0.1.1 and Waitlist 0.1.1 through npm trusted publishing. No runtime changes.

## 0.1.2

- **Billing** accepts RevenueCat test webhooks that send `null` for `is_family_share`.

## 0.1.1

- **Billing** settles actual usage above a reservation, including when the available balance becomes negative. Replaying a settlement with the same amount returns its original receipt.

## 0.1.0

- **Connector** provides read-only Better Auth views. Billing, waitlist access and partial name search are opt-in.
- **Billing** supports subscriptions, credit packs and recurring device licenses. Use Stripe for web payments and RevenueCat for mobile subscriptions and credit packs.
- **Waitlist** registers email addresses with rate limits and optional locale information. A signup creates no user account.
