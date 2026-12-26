# @betterlens/waitlist

Collect email addresses in your application's Better Auth database. Joining leaves accounts and sessions untouched. The plugin works independently of BetterLens and billing.

## Install

```sh
bun add @betterlens/waitlist
```

Register one plugin instance per auth service. Run your usual Better Auth migrations before serving requests. They create a `waitlist` table with an ID, unique email, optional locale and indexed creation date.

```ts
import { betterAuth } from "better-auth";
import { waitlist } from "@betterlens/waitlist";
import { database } from "./database.js";

export const auth = betterAuth({
  database,
  plugins: [waitlist()],
});
```

## Join

Send a public `POST /api/auth/waitlist/join` with a JSON body containing an email and an optional locale such as `fr` or `en-GB`. Under a custom Better Auth base path, append `/waitlist/join` to that path.

For a typed client, use Better Auth's built-in plugin inference.

```ts
import { createAuthClient } from "better-auth/client";
import { InferServerPlugin } from "better-auth/client/plugins";
import type { auth } from "./auth.js";

const client = createAuthClient({
  plugins: [InferServerPlugin<typeof auth, "betterlens-waitlist">()],
});

const { data, error } = await client.waitlist.join({ email: "hello@example.org", locale: "fr" });
```

Email addresses are trimmed and lowercased. New and duplicate submissions both return `{ "success": true }`. A duplicate preserves the first locale and date. Joining sends no email and does not verify address ownership.

## Limits

```ts
waitlist({ rateLimit: { window: 60, max: 5, globalMax: 100 } })
```

These are the defaults. Both limits respond with HTTP 429 and the remaining seconds in `X-Retry-After` before a waitlist database operation.

- `max` uses Better Auth's per-IP rule for the join path. Enable [Better Auth rate limiting](https://better-auth.com/docs/concepts/rate-limit) in the host and configure trusted client IPs behind a proxy. The limiter defaults to enabled in production. In-memory counters reset after the configured seconds since the last admitted request.
- `globalMax` caps validated joins across IPs in a rolling window of seconds. Duplicates count. The cap applies even when Better Auth's IP limiter is off. It lives in memory per plugin instance, resets on restart and is independent across replicas.

Each instance also allows four concurrent submissions, including duplicate checks. While all four slots are busy, additional requests immediately receive HTTP 429 with a one-second retry delay. They never enter a queue or consume a `globalMax` slot.

## Read-only access

With `@betterlens/connector` 0.3 or later, registering `waitlist()` automatically shares the directory and signup counts with the dashboard. Use `connector({ apiKey, waitlist: false })` to keep them private.
