# @betterlens/connector

Give BetterLens read-only views of a Better Auth project. The connector uses the application's Better Auth adapter. It opens an outbound WebSocket to BetterLens and uses your existing tables. No migration or public URL is required.

## Which views are shared?

The connector detects the Better Auth plugins registered in the same instance. Connecting a project shares supported views by default, including waitlist emails and billing data. This applies to WebSocket and HTTP.

To keep a view private, set its option to `false` before deploying. For example, to share waitlist signups but hide billing:

```ts
connector({ apiKey: process.env.BETTERLENS_CONNECTOR_KEY!, billing: false })
```

Set `waitlist: false` to hide waitlist data. Both options affect dashboard reads only. Signup and billing operations continue to work in your app. Unknown options and invalid values such as the string `"false"` stop the connector at startup.

## Install

In your Better Auth app, run

```sh
bun add @betterlens/connector
```

## Connect a project

1. Choose **Add project** in BetterLens. Name it, create it and copy the server variable shown once. Use a separate key per environment.
2. Store `BETTERLENS_CONNECTOR_KEY` in your server's secret manager. Keep it out of Git and browser bundles.
3. Register the server plugin and start your application. The dashboard opens when the connector comes online.

```ts
import { betterAuth } from "better-auth";
import { connector } from "@betterlens/connector";
import { database } from "./database.js";

export const auth = betterAuth({
  database,
  plugins: [connector({ apiKey: process.env.BETTERLENS_CONNECTOR_KEY! })],
});
```

The connector opens `wss://ws.betterlens.dev/connection/websocket` and verifies the signature, destination and expiration of each read. Up to two instances stay connected per project. Extra replicas wait two to five minutes between attempts. A read goes to one instance only. Use separate projects for local development and production.

If the app starts before BetterLens recognizes its key, the connector retries after 30 seconds, then doubles the delay up to five minutes. Register the same key in BetterLens and the app connects automatically.

To rotate the key, choose **Edit → Rotate key** and restart the server with the new variable. To disable the connector, remove the plugin.

## Short-lived serverless functions

For functions that cannot hold a connection open, use `connector({ apiKey, transport: "http" })`. Generate a random secret with `openssl rand -hex 32`. In **Connection options** choose **Serverless (HTTP)**, enter the same key and the public Better Auth base URL (for example `https://app.example.org/api/auth`). Anyone with that key can read the exposed views over HTTPS. To rotate it, update your server and edit the URL and key in BetterLens.

## Read-only views

Both transports support the same reads. Only HTTP mode exposes the routes below. Each route is a GET under the Better Auth base path. BetterLens sends `Authorization: Bearer <project key>`. Browser sessions cannot grant access. Responses use `Cache-Control: private, no-store`. Keep authorization headers and search terms out of access logs.

| Route | Returned data |
| --- | --- |
| `/betterlens/features` | Protocol version 1 and availability of name search, database sessions, organizations, waitlist, plans, credits and licenses |
| `/betterlens/overview` | Users, active sessions, registrations over 7 and 30 UTC days and five recent signups |
| `/betterlens/users` | Profiles, verification, linked providers and active session counts. Search by full email or user ID with `q`. Optional `verified`, `sort` and `order`. [Partial name search](#experimental-name-search) is opt-in. |
| `/betterlens/users/:id` | Profile, up to 100 recent linked accounts and 100 active sessions, with `moreAccounts` and `moreSessions` |
| `/betterlens/sessions` | Unexpired database sessions with user, IP, user agent and dates |
| `/betterlens/organizations` | Names, slugs and creation dates with the organization plugin |
| `/betterlens/organizations/:id/members` | Organization name and member profiles, roles and join dates |
| `/betterlens/waitlist` | Email, locale and registration time, ordered by email. Accepts `page` and `limit` and returns `items` and `hasMore` |
| `/betterlens/waitlist/overview` | Total registrations and counts over 7 and 30 UTC days, returned as `total`, `new7`, `new30` and `asOf` |
| `/betterlens/billing` | Optional active subscription and wallet counts. Pass `?userId=...` for the stored plan, source, expiration, conflict, credit balances and active licenses |
| `/betterlens/billing/subscriptions` | Active subscriptions only, with plan, provider and expiry |
| `/betterlens/billing/credits` | Available, monthly, permanent and reserved credits for each stored wallet |
| `/betterlens/billing/licenses` | Device licenses with ID, name, status and expiry. Pass `?userId=...` to select one account. |

The `version` field identifies the response format and is independent of the npm package version. Users, sessions, organizations and members return `hasMore` and accept `page` (starting at 1) and `limit` (1–100, default 25). The user directory reads at most 500 linked accounts and 500 sessions plus one overflow row. If either limit is exceeded, that column is `null` for the page. Open a user profile for details.

When sessions live only in secondary storage, features reports `sessions: false`. Overview, directory and profile responses return `sessions: null`, and the sessions route returns 404. The connector never reads secondary storage. No passwords, session tokens or OAuth tokens are returned.

### Waitlist

The connector detects `waitlist()` from `@betterlens/waitlist`. With `waitlist: false` or no plugin, both waitlist reads return 404. Waitlist registrations are counted separately from users.

### Experimental name search

**Disabled by default. Partial matches can scan the entire user table and slow down your application.** The connector runs through Better Auth. It never creates or checks indexes, inspects database extensions or sets SQL timeouts. Your application owns these settings.

For PostgreSQL with the default Better Auth table and column names, an application administrator can enable [pg_trgm](https://www.postgresql.org/docs/17/pgtrgm.html) and add a GIN index before opting in. Adapt the identifiers if you renamed them. Run [CREATE INDEX CONCURRENTLY](https://www.postgresql.org/docs/17/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY) outside a transaction.

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY user_name_trgm_idx ON "user" USING GIN (name gin_trgm_ops);
```

Check the query plan with your adapter and representative data, including searches with no matches. The 25-result cap limits what comes back. The database may still scan more rows, even with an index. Leave the feature off if that cost is unacceptable.

```ts
connector({ apiKey: process.env.BETTERLENS_CONNECTOR_KEY!, experimentalNameSearch: true })
```

The connector advertises `nameSearch: true` in `/betterlens/features`. In **Users**, choose **Name** and press Enter or click Search. Exact email and ID lookups never trigger a name search.

`GET /betterlens/users?name=mar` requests a case-insensitive substring match through the adapter. Case handling depends on the database. Use at least three consecutive letters or numbers, up to 256 characters. The connector rejects `%`, `_` and backslashes. Only `verified` can be combined with `name`. Results are unsorted, with up to 25 profiles, no total and no next page (`hasMore: false`). Refine the name to narrow the results.

### Billing

Use Connector 0.5 and Billing 0.5 together. The period schema replaces the previous wallet storage. Convert existing databases before enabling these views.

The connector reads the views provided by `@betterlens/billing` for the configured catalog. Set `billing: false` to disable them. Reads never refresh a provider, initialize a wallet, settle a charge or release a hold. A stored hold can remain visible until the next billing operation. An unused wallet has no recorded balance. Available credits already exclude reservations and may be negative.

Subscription and credit directories return `items` for up to 25 accounts ordered by user ID. Start without parameters. Pass the returned `next` as `?after=...` or `previous` as `?before=...`. Each page uses one range read and a batch lookup for names and emails. Credit pages also load the active periods in one bounded batch. There is no total count or offset. Disabled directories return 404.

The subscription list and overview count require a paid plan from the current catalog and an expiry strictly after the billing clock's current time. Filtering happens before pagination. A pack, a license or a checkout alone never qualifies. Free users remain visible in Users.

### License lookup

- `GET /betterlens/billing/licenses` returns up to 25 licenses, grouped by owner within the page.
- `GET /betterlens/billing/licenses?userId=USER_ID` lists one owner’s licenses across all statuses. Keep the same filter when passing `&after=NEXT` or `&before=PREVIOUS`. Use the returned cursors, which refer to license IDs.
- `GET /betterlens/billing?userId=USER_ID` includes `usage.consumed` and `usage.requests` for the current wallet period when a wallet exists. Use the matching Billing period schema for credit views. Request IDs stay in the application.
- `GET /betterlens/billing?userId=USER_ID` includes the active licenses in the account summary. If more than 100 are active, the summary returns `licenses: null`. Use the directory for all pages.

The directory fetches up to 26 rows to detect the next page and looks up the owners in one batch. A customer can appear on successive pages. Device records and Stripe identifiers stay private. A license-only catalog skips billing counts on the overview.

### Database load

Each connector instance allows four concurrent dashboard reads. The billing endpoints also share a limit of 15 requests per rolling second per instance. Excess requests receive HTTP 429 before a connector query. An overview uses at most five adapter reads, a user page or profile three, and a billing profile up to seven including the check for a replaced opening allowance. The connector reads only the displayed records and uses database counts for overview totals. BetterLens caches the project overview for up to one minute. Waitlist and billing totals are read directly from the connector, as are user details.

Exact counts and deep offset pagination can still be expensive. On large installations inspect query plans for the actual data distribution. Check indexes on `user(createdAt)`, `session(createdAt)`, `account(userId)` and `session(userId)` first. For large organizations check `member(organizationId, createdAt)`. For selective session expiry counts, evaluate `session(expiresAt)`. The billing plugin declares indexes on `billingPeriods(plan, endsAt)` and `billingPeriods(userId, endsAt)`. With multiple plans, SQLite may walk the user ID index to find enough active accounts. The application owns migrations. The connector never runs DDL.
