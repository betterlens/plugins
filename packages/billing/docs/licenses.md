# Recurring device licenses

Use a [license catalog](../examples/licenses.toml) with Stripe. Each paid recurring Stripe item creates a license for its owner. Renewals update the same record and preserve registrations. The account subscriptions and credits modules are independent.

Each license offer accepts an integer `maxDevices` (1–1000, default 1) and `maxReplacementsPerMonth` (0–1000, default 2). The replacement window is a rolling 30 days. A value of zero disables replacements.

## Buy and manage

Configure [Stripe and the webhook](providers.md#stripe), apply the [database migrations](providers.md#database) and enable the hosted customer portal. All paths below are relative to the Better Auth base path. Each operation requires an owner session.

| Operation | Request | Result |
| --- | --- | --- |
| Purchase | POST /stripe/checkout with {"license":"pro"} | Open the returned URL in a browser |
| Billing | POST /stripe/portal with {} | Open a fresh portal URL |
| Find licenses | GET /licenses/list with optional after cursor | Up to 50 items, optional next cursor |
| List devices | POST /licenses/list-devices with licenseId | Active device records and remaining allowance |
| Register | POST /licenses/register-device with licenseId, deviceId, deviceName | Idempotent for a registered device |
| Check | POST /licenses/check with licenseId, deviceId | Current license and device status |
| Replace | POST /licenses/replace-device with registration fields and replaceId | Revoke that row and register the caller in one transaction |

A verified positive payment, a matching invoice line and one active recurring item of quantity one are required. The checkout return page cannot grant access. A scheduled cancellation caps the expiry. A full refund of the current invoice revokes access. Apps that sell a single license per person should check existing purchases before offering checkout.

## Device identity and limits

Generate 32 random bytes once per installation. Store them in the local system keychain and send the 64 lowercase hex characters as deviceId over HTTPS. The server stores a digest. The public row identifier in devices[].id is used for replaceId. It cannot identify a device for check or registration. Names are display labels of up to 100 characters.

Check both status == "active" and deviceAuthorized on the same response. Refreshes update lastSeenAt. Responses include expiresAt, cancelAtPeriodEnd, currentDeviceId, devices, maxDevices, replacementsRemaining and nextReplacementAt. Never expose the account session or device ID in logs. The connector sees only the license projection. The application owns the refresh schedule and any local grace period.

Registration and replacement lock the parent license before counting slots. An occupied slot or exhausted allowance returns 409. Refresh before retrying. Repeating a completed replacement for the same device does not spend another replacement. There is no separate release endpoint. Sharing one mailbox cannot register an unlimited number of installations. Copying client state or modifying the application is outside this model.

## Database change

New installations use Better Auth migrations. For an existing code-based deployment, back up the database, stop the old application and remove its required code columns before enabling new writes. The [PostgreSQL migration](../examples/remove-license-codes.sql) preserves paid licenses. For SQLite rebuild billingLicenses using the current Better Auth schema, retaining id, userId, subscriptionId, license, status, expiresAt, cancelAtPeriodEnd and revision. Run the Better Auth migration to create billingLicenseDevices. Existing owners sign in to register their devices.
