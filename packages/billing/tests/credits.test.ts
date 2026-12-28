import { expect, test } from "bun:test";
import { billing as createBilling } from "../src/index.js";
import { setup, clock } from "../../../tests/helpers.js";

test("grant, renew, spend period first, then expire", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { initialCredits: 10, now: time.now } });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  expect((await wallet.balance(id)).available).toBe(10);
  expect((await wallet.purchase(id, "sale", 5)).applied).toBe(true);
  expect((await wallet.purchase(id, "sale", 5)).applied).toBe(false);
  const period = { id: "one", amount: 40, expiresAt: new Date(time.now().getTime() + 1000) };
  expect((await wallet.renew(id, period)).available).toBe(55);
  expect(await wallet.consume(id, time.operationId(), 25)).toMatchObject({
    available: 30,
    periodCredits: 15,
    permanentCredits: 15,
  });
  expect((await wallet.renew(id, period)).applied).toBe(false);
  time.advance(1000);
  expect(await wallet.balance(id)).toEqual({
    available: 15,
    periodCredits: 0,
    permanentCredits: 15,
    reservedCredits: 0,
    periodExpiresAt: null,
  });
});

test("failed or repeated funding and invalid amounts leave all money intact", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user, adapter } = await setup([plugin]);
  const { id } = await user();
  await expect(wallet.balance("unknown")).rejects.toThrow("UNKNOWN_USER");
  for (const units of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(wallet.purchase(id, "bad", units)).rejects.toThrow("Invalid credit amount");
    await expect(wallet.consume(id, Bun.randomUUIDv7(), units)).rejects.toThrow("Invalid credit amount");
  }
  expect((await wallet.purchase(id, "big", 3_000_000_000)).available).toBe(3_000_000_000);
  await expect(wallet.purchase(id, "big", 4)).rejects.toThrow("CONFLICT");
  await expect(wallet.purchase(id, "extra", Number.MAX_SAFE_INTEGER)).rejects.toThrow(
    "Invalid credit amount",
  );
  expect((await wallet.balance(id)).available).toBe(3_000_000_000);
  expect(await adapter.count({ model: "billingCreditPayments" })).toBe(1);
});

test("older grants never replace a newer wallet period and a consumed operation cannot repeat", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { now: time.now } });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  await wallet.renew(id, { id: "new", amount: 25, expiresAt: new Date(+time.now() + 60000) });
  const op = time.operationId();
  expect((await wallet.consume(id, op, 5)).replayed).toBe(false);
  expect((await wallet.consume(id, op, 5)).replayed).toBe(true);
  for (const delta of [0, 30000]) {
    expect(
      (await wallet.renew(id, { id: "old", amount: 100, expiresAt: new Date(+time.now() + delta) })).applied,
    ).toBe(false);
  }
  expect((await wallet.balance(id)).available).toBe(20);
});

test("first balance and concurrent first writes leave the Better Auth profile untouched", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { now: time.now } });
  const { adapter, user } = await setup([plugin]);
  const { id } = await user();
  const profile = () => adapter.findOne({ model: "user", where: [{ field: "id", value: id }] });
  const before = await profile();
  time.advance(10_000);
  expect((await plugin.credits.balance(id)).available).toBe(0);
  expect(await adapter.count({ model: "billingWallets" })).toBe(0);
  await Promise.all(["a", "b"].map((ref) => plugin.credits.purchase(id, ref, 5)));
  expect((await plugin.credits.balance(id)).available).toBe(10);
  expect(await adapter.count({ model: "billingWallets" })).toBe(1);
  expect(await profile()).toEqual(before);
});

test("a balance read only writes when a hold actually expires", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { now: time.now } });
  const wallet = plugin.credits;
  const { user, adapter } = await setup([plugin]);
  const { id } = await user();
  const row = () =>
    adapter.findOne<{ touchedAt: Date }>({
      model: "billingWallets",
      where: [{ field: "userId", value: id }],
    });
  await wallet.renew(id, { id: "month", amount: 5, expiresAt: new Date(+time.now() + 1000) });
  await wallet.reserve(id, time.operationId(), 2);
  const before = await row();
  time.advance(500);
  expect((await wallet.balance(id)).available).toBe(3);
  time.advance(500);
  expect((await wallet.balance(id)).available).toBe(0);
  expect((await row())?.touchedAt).toEqual(before?.touchedAt);
  time.advance(900000);
  expect((await wallet.balance(id)).reservedCredits).toBe(0);
  expect((await row())?.touchedAt).toEqual(time.now());
});

test("deleting an account cannot make a payment usable again", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user, adapter } = await setup([plugin]);
  const first = await user(),
    second = await user("other@example.org");
  await wallet.purchase(first.id, "sale", 10);
  await adapter.delete({ model: "user", where: [{ field: "id", value: first.id }] });
  await expect(wallet.purchase(second.id, "sale", 10)).rejects.toThrow("CONFLICT");
  expect((await wallet.balance(second.id)).available).toBe(0);
});

test("a pack refund debits once and the negative balance survives a release and a new purchase", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  await wallet.purchase(id, "pack", 100);
  await wallet.consume(id, Bun.randomUUIDv7(), 80);
  const pending = Bun.randomUUIDv7();
  await wallet.reserve(id, pending, 15);
  const refunds = await Promise.all([wallet.refund(id, "pack"), wallet.refund(id, "pack")]);
  expect(refunds.filter((r) => r.applied)).toHaveLength(1);
  expect(await wallet.balance(id)).toMatchObject({ available: -95, reservedCredits: 15 });
  expect(await wallet.release(id, pending)).toMatchObject({ available: -80, reservedCredits: 0 });
  await expect(wallet.consume(id, Bun.randomUUIDv7(), 1)).rejects.toThrow("INSUFFICIENT_CREDITS");
  await expect(wallet.reserve(id, Bun.randomUUIDv7(), 1)).rejects.toThrow("INSUFFICIENT_CREDITS");
  expect((await wallet.purchase(id, "recovery", 90)).available).toBe(10);
});

test("settling 30 of 80 returns 50 even after a refund and another purchase", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  await wallet.purchase(id, "pack", 100);
  const job = Bun.randomUUIDv7();
  await wallet.reserve(id, job, 80);
  expect(await wallet.refund(id, "pack")).toMatchObject({ available: -80, reservedCredits: 80 });
  expect((await wallet.purchase(id, "another", 50)).available).toBe(-30);
  expect(await wallet.settle(id, job, 30)).toMatchObject({ available: 20, reservedCredits: 0 });
  expect(await wallet.settle(id, job, 30)).toMatchObject({ available: 20, replayed: true });
});

test("a monthly deficit expires with its period and never changes the permanent balance", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { now: time.now } });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  await wallet.purchase(id, "pack", 50);
  await wallet.renew(id, { id: "p1", amount: 100, expiresAt: new Date(+time.now() + 1000) });
  const generation = time.operationId();
  await wallet.reserve(id, generation, 30);
  expect(await wallet.refund(id, "p1")).toMatchObject({ periodCredits: -30, reservedCredits: 30 });
  expect(await wallet.settle(id, generation, 20)).toMatchObject({
    periodCredits: -20,
    permanentCredits: 50,
    available: 30,
  });
  await expect(wallet.reserve(id, time.operationId(), 31)).rejects.toThrow("INSUFFICIENT_CREDITS");
  expect(await wallet.consume(id, time.operationId(), 10)).toMatchObject({
    periodCredits: -20,
    permanentCredits: 40,
  });
  time.advance(1000);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 40, available: 40 });
});

test("refund before purchase nets to zero and old refunds never debit a new period", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  await wallet.refund(id, "reordered");
  expect((await wallet.purchase(id, "reordered", 50)).available).toBe(0);
  const expiresAt = new Date(Date.now() + 60000);
  await wallet.renew(id, { id: "p1", amount: 100, expiresAt });
  await wallet.renew(id, { id: "p2", amount: 50, expiresAt: new Date(+expiresAt + 60000) });
  expect((await wallet.refund(id, "p1")).periodCredits).toBe(50);
});

test("a balance read racing cleanup never reports a hold that expired before the read", async () => {
  const time = clock();
  const plugin = createBilling({
    credits: { initialCredits: 10, now: time.now, reservationTimeoutSeconds: 5 },
  });
  const wallet = plugin.credits;
  const { user, adapter } = await setup([plugin]);
  const { id } = await user();
  await wallet.reserve(id, time.operationId(), 10);
  time.advance(10000);
  const find = adapter.findOne.bind(adapter);
  let concurrent: Promise<unknown> | undefined;
  adapter.findOne = async <T>(query: Parameters<typeof find>[0]) => {
    const row = await find<T>(query);
    if (!concurrent) {
      concurrent = wallet.balance(id);
      await concurrent;
    }
    return row;
  };
  expect(await wallet.balance(id)).toMatchObject({ available: 10, reservedCredits: 0 });
  expect(concurrent).toBeDefined();
  expect((await wallet.consume(id, time.operationId(), 10)).available).toBe(0);
});

test("partial refunds, full refunds and reversals adjust only the original payment", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  const refund = (refundAmount: number, adjustedAt: number) =>
    wallet.refund(id, { reference: "sale", refundAmount, paymentAmount: 100, adjustedAt });
  await wallet.purchase(id, "sale", 100);
  await wallet.consume(id, Bun.randomUUIDv7(), 80);
  await wallet.renew(id, { id: "month", amount: 50, expiresAt: new Date(Date.now() + 60000) });
  expect(await refund(10, 1)).toMatchObject({ permanentCredits: 10, periodCredits: 50 });
  expect(await refund(100, 2)).toMatchObject({ permanentCredits: -80, periodCredits: 50, available: -30 });
  await wallet.purchase(id, "later", 30);
  expect(await refund(100, 3)).toMatchObject({ permanentCredits: -50, applied: false });
  expect(await refund(10, 1)).toMatchObject({ permanentCredits: -50, applied: false });
  expect(await refund(0, 4)).toMatchObject({ permanentCredits: 50, periodCredits: 50 });
  expect(await refund(0, 5)).toMatchObject({ permanentCredits: 50, applied: false });
});

test("refund reversals and reservation timeouts return credits to their original balances", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { now: time.now, reservationTimeoutSeconds: 1 } });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  const { id } = await user();
  const reverse = (reference: string) =>
    wallet.refund(id, { reference, paymentAmount: 1, refundAmount: 0, adjustedAt: +time.now() });
  await wallet.purchase(id, "pack", 10);
  await wallet.renew(id, { id: "period", amount: 10, expiresAt: new Date(+time.now() + 60000) });
  const both = time.operationId();
  await wallet.reserve(id, both, 18);
  await wallet.refund(id, "period");
  await wallet.refund(id, "pack");
  time.advance(1);
  await reverse("pack");
  expect(await wallet.settle(id, both, 6)).toMatchObject({ periodCredits: -6, permanentCredits: 10 });
  expect(await reverse("period")).toMatchObject({ periodCredits: 4, permanentCredits: 10 });
  await wallet.reserve(id, time.operationId(), 14);
  await wallet.refund(id, "pack");
  await wallet.purchase(id, "new", 20);
  time.advance(1000);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 4, permanentCredits: 20 });
  expect((await reverse("pack")).permanentCredits).toBe(30);
});

test("a partial refund applies once regardless of which reservation finishes first", async () => {
  const plugin = createBilling({ credits: {} });
  const wallet = plugin.credits;
  const { user } = await setup([plugin]);
  for (const first of ["release", "settle"]) {
    const { id } = await user(first + "@example.com");
    await wallet.purchase(id, first, 100);
    const a = Bun.randomUUIDv7();
    await wallet.reserve(id, a, 50);
    const b = Bun.randomUUIDv7();
    await wallet.reserve(id, b, 50);
    const refund = { reference: first, refundAmount: 50, paymentAmount: 100, adjustedAt: 1 };
    expect(await wallet.refund(id, refund)).toMatchObject({ available: -50, reservedCredits: 100 });
    if (first === "release") await wallet.release(id, a);
    await wallet.settle(id, b, 50);
    if (first === "settle") await wallet.release(id, a);
    expect(await wallet.balance(id)).toMatchObject({ available: 0, reservedCredits: 0 });
    expect((await wallet.refund(id, { ...refund, refundAmount: 0, adjustedAt: 2 })).available).toBe(50);
  }
});

test("the same social identity cannot reclaim welcome credits after deletion", async () => {
  const plugin = createBilling({ credits: { initialCredits: 500 } });
  const { adapter, user } = await setup([plugin]);
  async function register(email: string) {
    const { id } = await user(email);
    await adapter.create({
      model: "account",
      data: { userId: id, providerId: "google", accountId: "same-subject", createdAt: new Date(), updatedAt: new Date() },
    });
    return id;
  }
  const id = await register("first@example.org");
  expect((await plugin.credits.balance(id)).available).toBe(500);
  await adapter.delete({ model: "user", where: [{ field: "id", value: id }] });
  const next = await register("second@example.org");
  expect((await plugin.credits.balance(next)).available).toBe(0);
  expect(await adapter.count({ model: "billingWelcomeCredits" })).toBe(1);
});
