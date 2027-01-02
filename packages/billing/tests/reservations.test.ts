import { expect, test } from "bun:test";
import { billing as createBilling, type CreditOptions } from "../src/index.js";
import { setup, clock, database, postgres } from "../../../tests/helpers.js";

async function fixture(options: CreditOptions = {}) {
  const time = clock();
  const plugin = createBilling({
    credits: { initialCredits: 10, now: time.now, reservationTimeoutSeconds: 30, ...options },
  });
  const wallet = plugin.credits;
  const { user, adapter } = await setup([plugin]);
  const { id } = await user();
  return { wallet, id, time, adapter, user };
}

test.skipIf(!postgres)(
  "PostgreSQL blocks two independent writers, then settles and refunds exactly once",
  async () => {
    const db = await database();
    if (!("connect" in db)) throw new Error("PostgreSQL required");
    const time = clock();
    const plugin = createBilling({ credits: { now: time.now } });
    const wallet = plugin.credits;
    const { user } = await setup([plugin], db);
    const { id } = await user();
    await wallet.purchase(id, "sale", 10);
    const hold = time.operationId();
    await wallet.reserve(id, hold, 10);

    // Hold the wallet until PostgreSQL itself reports two separate waiting backends.
    const owner = await db.connect();
    try {
      await owner.query("BEGIN");
      await owner.query('SELECT 1 FROM "billingAccounts" WHERE "userId" = $1 FOR UPDATE', [id]);
      const writes = Promise.allSettled([wallet.refund(id, "sale"), wallet.settle(id, hold, 4)]);
      const deadline = Date.now() + 3000;
      let waiting = 0;
      do {
        const result = await db.query(`SELECT count(DISTINCT pid)::int AS waiting FROM pg_stat_activity
        WHERE application_name = current_schema() AND wait_event_type = 'Lock'`);
        waiting = result.rows[0].waiting;
        if (waiting === 2) break;
        await Bun.sleep(10);
      } while (Date.now() < deadline);
      await owner.query("COMMIT");
      expect((await writes).map((w) => w.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(waiting).toBe(2);
    } finally {
      owner.release(true);
    }
    expect(await wallet.balance(id)).toMatchObject({ available: -4, reservedCredits: 0 });
    const reversal = { reference: "sale", refundAmount: 0, paymentAmount: 1, adjustedAt: +time.now() + 1 };
    expect((await wallet.refund(id, reversal)).available).toBe(6);
    expect((await wallet.refund(id, reversal)).available).toBe(6);
  },
);

test("parallel first use and debits cannot overdraw", async () => {
  const { wallet, id, adapter, time } = await fixture();
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () => wallet.reserve(id, time.operationId(), 2)),
  );
  const failures = results.filter((r) => r.status === "rejected");
  for (const result of failures) expect(result.reason).toMatchObject({ code: "INSUFFICIENT_CREDITS" });
  expect(failures).toHaveLength(15);
  expect(await wallet.balance(id)).toMatchObject({ available: 0, reservedCredits: 10 });
  expect(
    await adapter.count({
      model: "billingUsage",
      where: [
        { field: "userId", value: id },
        { field: "status", value: "pending" },
      ],
    }),
  ).toBe(5);
});

test("concurrent duplicate reservations, purchases and settlements apply once", async () => {
  const { wallet, id, time } = await fixture();
  const repeat = <T>(fn: () => Promise<T>) => Promise.all(Array.from({ length: 8 }, fn));
  expect((await repeat(() => wallet.purchase(id, "sale", 10))).filter((r) => r.applied)).toHaveLength(1);
  const op = time.operationId();
  expect((await repeat(() => wallet.reserve(id, op, 15))).filter((r) => !r.replayed)).toHaveLength(1);
  expect((await repeat(() => wallet.settle(id, op, 6))).filter((r) => !r.replayed)).toHaveLength(1);
  expect((await wallet.balance(id)).available).toBe(14);
  await expect(wallet.release(id, op)).rejects.toThrow("CONFLICT");
  await expect(wallet.settle(id, op, 4)).rejects.toThrow("CONFLICT");
});

test("partially settle a hold across buckets and reject conflicting retries", async () => {
  const { wallet, id, time } = await fixture();
  await wallet.renew(id, { id: "month1", amount: 5, expiresAt: new Date(+time.now() + 5000) });
  const op = time.operationId();
  expect(await wallet.reserve(id, op, 12)).toMatchObject({ available: 3, periodCredits: 0 });
  await expect(wallet.reserve(id, op, 10)).rejects.toThrow("CONFLICT");
  expect(await wallet.settle(id, op, 2)).toMatchObject({ periodCredits: 3, permanentCredits: 10 });
  const secondOp = time.operationId();
  await wallet.reserve(id, secondOp, 9);
  expect(await wallet.settle(id, secondOp, 5)).toMatchObject({ periodCredits: 0, permanentCredits: 8 });
});

test("settle above the hold spends remaining period credits then permits a deficit once", async () => {
  const { wallet, id, time } = await fixture();
  await wallet.renew(id, { id: "month", amount: 20, expiresAt: new Date(+time.now() + 5000) });
  const op = time.operationId();
  await wallet.reserve(id, op, 16);
  const result = await wallet.settle(id, op, 31);
  expect(result).toMatchObject({ consumed: 31, periodCredits: 0, available: -1, reservedCredits: 0 });
  expect(await wallet.settle(id, op, 31)).toMatchObject({ available: -1, replayed: true });
  await expect(wallet.reserve(id, time.operationId(), 1)).rejects.toThrow("INSUFFICIENT_CREDITS");
});

test("release after renewal restores only the permanent part", async () => {
  const { wallet, id, time } = await fixture();
  await wallet.renew(id, { id: "m1", amount: 5, expiresAt: new Date(+time.now() + 5000) });
  const op = time.operationId();
  await wallet.reserve(id, op, 12);
  time.advance(5001);
  await wallet.renew(id, { id: "m2", amount: 5, expiresAt: new Date(+time.now() + 5000) });
  expect(await wallet.release(id, op)).toMatchObject({
    available: 15,
    periodCredits: 5,
    permanentCredits: 10,
  });
  expect((await wallet.release(id, op)).replayed).toBe(true);
});

test("expired holds release on demand, refuse late settlement and prune receipts", async () => {
  const { wallet, id, time, adapter } = await fixture();
  const op = time.operationId();
  await wallet.reserve(id, op, 10);
  time.advance(30000);
  await expect(wallet.settle(id, op, 6)).rejects.toThrow("EXPIRED");
  expect((await wallet.reserve(id, op, 10)).status).toBe("expired");
  await wallet.reserve(id, time.operationId(), 10);
  time.advance(30000);
  expect((await wallet.reserve(id, time.operationId(), 10)).available).toBe(0);
  time.advance(24 * 3_600_000);
  expect((await wallet.balance(id)).available).toBe(10);
  expect(await adapter.count({ model: "billingUsage" })).toBe(0);
});

/* Current period usage */

test("only positive debits count, grouped per request even when settled concurrently", async () => {
  const { wallet, id, time, adapter } = await fixture();
  const usage = () => adapter.findOne({ model: "billingAccounts", where: [{ field: "userId", value: id }] });
  const a = time.operationId(),
    b = time.operationId(),
    empty = time.operationId(),
    cancelled = time.operationId();
  await wallet.reserve(id, a, 2, "reply");
  await wallet.reserve(id, b, 2, "reply");
  await wallet.reserve(id, empty, 1, "reply");
  await wallet.reserve(id, cancelled, 1);
  await wallet.settle(id, empty, 0);
  await wallet.release(id, cancelled);
  expect(await usage()).toMatchObject({ creditsConsumed: 0, requestCount: 0 });
  await expect(wallet.reserve(id, a, 2, "other")).rejects.toThrow("CONFLICT");
  await Promise.all([wallet.settle(id, b, 1), wallet.settle(id, a, 3)]);
  await wallet.settle(id, b, 1);
  await wallet.consume(id, time.operationId(), 1, "reply");
  const direct = time.operationId();
  await wallet.consume(id, direct, 1);
  await wallet.consume(id, direct, 1);
  expect(await usage()).toMatchObject({ creditsConsumed: 6, requestCount: 2 });
  time.advance(24 * 3_600_000);
  await wallet.consume(id, time.operationId(), 1);
  expect(await adapter.count({ model: "billingUsage" })).toBe(1);
  expect(await usage()).toMatchObject({ creditsConsumed: 7, requestCount: 3 });
});

test("renewal resets usage once and late settlements stay out of the new period", async () => {
  const { wallet, id, time, adapter } = await fixture();
  const usage = (periodId = "month") =>
    adapter.findOne({
      model: "billingPeriods",
      where: [
        { field: "userId", value: id },
        { field: "periodId", value: periodId },
      ],
    });
  const period = { id: "month", amount: 10, expiresAt: new Date(+time.now() + 5000) };
  await wallet.consume(id, time.operationId(), 3, "message");
  const hold = time.operationId();
  await wallet.reserve(id, hold, 2);
  await wallet.renew(id, period);
  await wallet.settle(id, hold, 2);
  expect(await usage()).toMatchObject({ creditsConsumed: 0, requestCount: 0 });
  await wallet.consume(id, time.operationId(), 4, "message");
  await wallet.consume(id, time.operationId(), 2, "message");
  await wallet.renew(id, period);
  expect(await usage()).toMatchObject({ creditsConsumed: 6, requestCount: 1 });
  await wallet.renew(id, { ...period, id: "next", expiresAt: new Date(+time.now() + 10000) });
  expect(await usage("next")).toMatchObject({ creditsConsumed: 0, requestCount: 0 });
});

/* Operation IDs and receipt retention */

test("all wallet commands require UUIDv7 and treat both letter cases as the same operation", async () => {
  const { wallet, id, time } = await fixture();
  for (const invalid of ["job-123", crypto.randomUUID()]) {
    await expect(wallet.reserve(id, invalid, 1)).rejects.toThrow("UUID");
    await expect(wallet.consume(id, invalid, 1)).rejects.toThrow("UUID");
    await expect(wallet.settle(id, invalid, 1)).rejects.toThrow("UUID");
    await expect(wallet.release(id, invalid)).rejects.toThrow("UUID");
  }
  const op = time.operationId();
  await wallet.consume(id, op.toUpperCase(), 3);
  expect(await wallet.consume(id, op, 3)).toMatchObject({ operationId: op, replayed: true, available: 7 });
});

test("idempotencyHours requires a positive whole number of hours", () => {
  for (const idempotencyHours of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    expect(() => createBilling({ credits: { idempotencyHours } })).toThrow("idempotencyHours");
});

for (const hours of [24, 7, 48]) {
  test("completed operations cannot debit again after " + hours + " hours", async () => {
    const { wallet, id, time, adapter } = await fixture(hours === 24 ? {} : { idempotencyHours: hours });
    const debit = time.operationId();
    const hold = time.operationId();
    await wallet.purchase(id, "sale", 5);
    await wallet.consume(id, debit, 3);
    await wallet.reserve(id, hold, 4);
    await wallet.release(id, hold);

    time.advance(hours * 3_600_000 - 1);
    expect((await wallet.consume(id, debit, 3)).replayed).toBe(true);
    expect((await wallet.reserve(id, hold, 4)).status).toBe("released");

    time.advance(1);
    expect((await wallet.purchase(id, "sale", 5)).applied).toBe(false);
    expect(await adapter.count({ model: "billingUsage" })).toBe(0);
    await expect(wallet.consume(id, debit, 3)).rejects.toThrow("OPERATION_EXPIRED");
    await expect(wallet.reserve(id, hold, 4)).rejects.toThrow("OPERATION_EXPIRED");
    expect(await wallet.balance(id)).toMatchObject({ available: 12, reservedCredits: 0 });
  });
}

test("the UUID timestamp gates new spending and never cuts a live reservation short", async () => {
  const { wallet, id, time } = await fixture({ idempotencyHours: 1, reservationTimeoutSeconds: 7200 });
  const held = time.operationId();
  const unused = time.operationId();
  const delayed = time.operationId();
  await wallet.reserve(id, held, 4);
  time.advance(3_600_000 - 1);
  await wallet.consume(id, delayed, 2);
  time.advance(1);
  await expect(wallet.consume(id, unused, 1)).rejects.toThrow("OPERATION_EXPIRED");
  expect((await wallet.consume(id, delayed, 2)).replayed).toBe(true);
  expect((await wallet.reserve(id, held, 4)).replayed).toBe(true);
  expect(await wallet.settle(id, held, 3)).toMatchObject({ available: 5, reservedCredits: 0 });
});

test("an unknown UUID from the future cannot extend the retry window", async () => {
  const { wallet, id, time } = await fixture();
  const future = Bun.randomUUIDv7("hex", +time.now() + 1);
  await expect(wallet.consume(id, future, 1)).rejects.toThrow("OPERATION_IN_FUTURE");
  expect((await wallet.balance(id)).available).toBe(10);
});

/* Reservation ownership and balances */

test("one user cannot settle another user's operation", async () => {
  const { wallet, id, user, time } = await fixture();
  const other = await user("second@example.org");
  const op = time.operationId();
  await wallet.reserve(id, op, 10);
  await expect(wallet.settle(other.id, op, 5)).rejects.toThrow("UNKNOWN_RESERVATION");
  expect((await wallet.reserve(other.id, op, 1)).available).toBe(9);
  expect((await wallet.balance(id)).available).toBe(0);
});

test("a negative period cannot hide an overflow when a reservation is released", async () => {
  const { wallet, id, time } = await fixture();
  const op = time.operationId();
  await wallet.reserve(id, op, 10);
  await wallet.renew(id, { id: "month", amount: 10, expiresAt: new Date(+time.now() + 5000) });
  await wallet.consume(id, time.operationId(), 10);
  await wallet.refund(id, "month");
  await expect(wallet.purchase(id, "new", Number.MAX_SAFE_INTEGER)).rejects.toThrow("Invalid credit amount");
  expect(await wallet.release(id, op)).toMatchObject({ permanentCredits: 10, reservedCredits: 0 });
});

test("more than one batch of expired holds is released once", async () => {
  const { wallet, id, time } = await fixture();
  await wallet.purchase(id, "pack", 91);
  for (let i = 0; i < 101; i++) await wallet.reserve(id, time.operationId(), 1);
  expect((await wallet.balance(id)).reservedCredits).toBe(101);
  time.advance(30000);
  expect(await wallet.balance(id)).toMatchObject({ reservedCredits: 0, available: 101 });
  expect((await wallet.balance(id)).available).toBe(101);
});

test("settle and release racing have exactly one winner", async () => {
  const { wallet, id, time } = await fixture();
  const op = time.operationId();
  await wallet.reserve(id, op, 9);
  const [settle, release] = await Promise.allSettled([wallet.settle(id, op, 5), wallet.release(id, op)]);
  expect([settle, release].filter((r) => r.status === "rejected")).toMatchObject([
    { reason: { code: "CONFLICT" } },
  ]);
  expect(await wallet.balance(id)).toMatchObject({
    reservedCredits: 0,
    available: settle.status === "fulfilled" ? 5 : 10,
  });
});

test("a successful generation can settle against its original hold after period expiry", async () => {
  const { wallet, id, time } = await fixture();
  await wallet.renew(id, { id: "old", amount: 5, expiresAt: new Date(+time.now() + 5000) });
  const op = time.operationId();
  await wallet.reserve(id, op, 11);
  time.advance(5000);
  expect(await wallet.settle(id, op, 7)).toMatchObject({
    available: 8,
    periodCredits: 0,
    reservedCredits: 0,
  });
});
