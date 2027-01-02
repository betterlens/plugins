# Credits

A paid subscription can grant a monthly allowance. A pack adds permanent credits, even on a free account. A positive allowance or a pack enables the wallet automatically. A subscription with `credits = 0` grants access only.

## Read the balance

~~~ts
const wallet = payments.credits;
const balance = await wallet.balance(userId);
~~~

| Field | Example | Meaning |
| --- | ---: | --- |
| `periodCredits` | 20 | Unreserved credits left this month |
| `permanentCredits` | 50 | Unreserved pack credits |
| `reservedCredits` | 80 | Credits held for unfinished jobs |
| `available` | 70 | Amount the user can spend now |

Here the user started with 100 monthly credits and a 50-credit pack. The reservation already reduced `available`. Spending uses monthly credits first. `periodExpiresAt` is null when there is no active period.

A balance read can release timed-out reservations without contacting a provider. When initial credits are enabled, the first wallet operation records a hash of the provider and account ID, or the normalized email for password accounts. The claim survives account deletion.

## Charge a job

Generate a UUIDv7 on the backend with `Bun.randomUUIDv7()` when creating each job. Save it with the job before the first wallet call. Reuse that ID on every retry.

For a fixed cost of 5 credits, charge once with `await wallet.consume(userId, job.id, 5)`.

For a variable cost, reserve the maximum and settle the actual amount.

~~~ts
const hold = await wallet.reserve(userId, job.id, 80);
if (hold.status === "pending" && !hold.replayed) {
  // The job completed and used 30 credits.
  await wallet.settle(userId, job.id, 30);
}
~~~

Settlement charges actual usage, including amounts above the reservation. Excess uses remaining credits from the original active period first, then permanent credits, which can become negative. In the example it returns 50 credits, bringing `available` to 120. On job failure, call `await wallet.release(userId, job.id)`. Unused monthly credits only return to their original period.

If a response is lost, retry the same operation with the same amounts. A matching receipt returns `replayed: true` and the current balance. Check your job state before resuming work. A conflicting amount fails. New spending fails with `INSUFFICIENT_CREDITS` when the available balance is too low.

## Timeouts and retries

| Setting under `credits` | Default | Effect |
| --- | --- | --- |
| `reservationTimeoutSeconds` | 900 | A pending reservation expires after this many seconds. Maximum 86,400. |
| `idempotencyHours` | 24 | Retry window for spending operations, in positive whole hours. |

Expired reservations are released on the next wallet operation. Late settlement fails. A pending reservation keeps its own deadline.

Wallet writes clean up completed usage receipts after the retry window measured from first acceptance. Payment references and refunds are stored separately. Without a receipt, `reserve` and `consume` check the UUID timestamp. An old ID fails with `OPERATION_EXPIRED` and a future ID with `OPERATION_IN_FUTURE`. Both return HTTP 409. Invalid UUIDs return HTTP 400.

To allow two days of retries, set `credits: { idempotencyHours: 48 }`. Keep the original deadline for jobs already in progress. Increasing the window can make a previously deleted operation ID eligible again.

## Usage per period

Each positive debit counts once. For a request with several billed steps, pass a shared `requestId` as the fourth argument to `reserve` or `consume`. Each step still needs its own UUIDv7 operation ID. The wallet adds all settled costs and counts one request per group within the receipt retention window. Zero-cost steps, holds and releases do not count.

The counters start at zero, survive receipt cleanup and reset when the wallet changes period. A late settlement for an earlier period leaves the new totals unchanged. Wallets without a paid period accumulate usage until the first paid period starts.

## Payments and refunds

- Each verified paid period carries its own quota and remaining balance. A renewal received early becomes available at its start. The earlier balance is usable until then. Trials and free months grant no credits. A paid introductory month qualifies.
- An effective paid plan change starts a new period with its full quota. Upgrading from an exhausted 100-credit plan to a 300-credit plan gives 300 credits, including when the provider billed a price adjustment. The purchased plan on the receipt distinguishes a price adjustment for the same plan from two different plans with equal quotas. Held credits can only return to their original period.
- A paid pack adds its size times the quantity. Duplicate payments and refunds have no further effect. A refund arriving first is applied when its payment arrives.
- A refund debits the original balance and leaves outstanding reservations unchanged. Available credits can become negative. Partial refunds use the cumulative refunded fraction, rounded down to whole credits. A reversal restores the difference. It cannot extend an expired term or override loss of ownership. For an active Stripe term, access follows the subscription status. A full refund of a future term disables that grant.
- A monthly balance, including a deficit, stops counting when access to that period ends. Reconfirming the same period does not refill it. A new paid month starts with its full allowance. Permanent balances and deficits carry forward.

### Example of a pack refund during a job

| Event | Available | Reserved |
| --- | ---: | ---: |
| Buy 100 credits | 100 | 0 |
| Reserve 80 | 20 | 80 |
| Refund the entire pack | −80 | 80 |
| Settle the job for 30 | −30 | 0 |
| Buy another 100 credits | 70 | 0 |

## Separate backend

Set `credits.serviceToken` on the server to enable the POST routes. Use a separate random secret of at least 32 printable ASCII characters without spaces. Send `Authorization: Bearer <serviceToken>` from the backend. Keep the token out of client apps.

| Route under `/api/auth` | Input |
| --- | --- |
| GET `/credits/balance` | Signed-in user's session |
| POST `/credits/pack-stats` | `userId`, `days` |
| POST `/credits/reserve` or `/credits/consume` | `userId`, `operationId`, `amount` |
| POST `/credits/settle` | `userId`, `operationId`, `actual` |
| POST `/credits/release` | `userId`, `operationId` |

For a request with multiple steps, send the same `X-BetterLens-Request-Id` header on each reserve or consume call. Use an opaque identifier of up to 256 characters.

`await wallet.packStats(userId, { days: 30 })` counts gross purchases. Two 50-credit packs count as `{ packs: 2, credits: 100 }` even after a refund. Your app decides whether to limit purchases.

## Standalone wallet

Register `const payments = billing({ credits: {} })` in Better Auth for a wallet without a catalog or payment provider. `initialCredits` defaults to zero. With subscriptions the opening allowance has no expiry and is replaced when the first funded period starts, even if the renewal arrived early or the user stayed offline for the whole period. Without subscriptions it is permanent. Purchased packs remain separate in both cases.

After Better Auth initializes, trusted server code can fund the wallet. Use a unique payment reference and reuse it for the corresponding refund.

~~~ts
const wallet = payments.credits;
await wallet.purchase(userId, "order_123", 50);
await wallet.refund(userId, "order_123");
~~~

Use `wallet.renew(userId, { id, amount, startsAt, expiresAt })` for a period with a unique ID and a future expiry. Omitting `startsAt` starts it immediately. For provider purchases, [webhooks](providers.md#stripe-webhook) apply payments and refunds automatically.

[Back to setup](../README.md)
