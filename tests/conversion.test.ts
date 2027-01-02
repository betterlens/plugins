import { expect, test } from "bun:test";
import { billing } from "../packages/billing/src/index.js";
import { convertBilling } from "../scripts/convert-billing.js";
import { clock, setup, token } from "./helpers.js";

/* Frozen 0.4 rows. The target uses the actual Better Auth database. */
async function fixture() {
  const { now, operationId } = clock();
  const plugin = billing({
    catalog: { subscriptions: { pro: { credits: 100, revenuecat: { ios: "month", android: "month" } } } },
    providers: {
      revenuecat: { environment: "SANDBOX", entitlement: "paid", apiKey: "test", webhookToken: token },
    },
    credits: { now },
  });
  const { adapter, user } = await setup([plugin]);
  const { id: userId } = await user();
  const periodId = "rc:SANDBOX:app_store:one";
  const subscription = { userId, subscriptionSource: "ios", subscriptionId: periodId };
  await adapter.create({ model: "billingAccounts", data: subscription });
  const end = new Date(+now() + 60000);
  const hold = operationId();
  await adapter.create({
    model: "billingUsage",
    data: {
      userId,
      operationId: hold,
      periodId,
      periodReserved: 10,
      permanentReserved: 0,
      status: "pending",
      consumed: 0,
      createdAt: now(),
      expiresAt: end,
    },
  });
  const fact = { userId, subscriptionId: periodId, periodId, plan: "pro", startsAt: now() };
  const receipt = { userId, refundAmount: 0, paymentAmount: 1, adjustedAt: 0, pending: false };
  const payments = [
    { ...receipt, reference: periodId, periodId, amount: 100 },
    {
      ...receipt,
      reference: "pack",
      periodId: null,
      amount: 40,
      packId: "small",
      quantity: 1,
      purchasedAt: now(),
    },
  ];
  const rows: Record<string, unknown[]> = {
    billingAccounts: [{ ...subscription, plan: "pro", planExpiresAt: end }],
    billingWallets: [
      {
        userId,
        periodId,
        periodExpiresAt: end,
        periodCredits: 85,
        permanentCredits: 40,
        reservedCredits: 10,
        creditsConsumed: 5,
        requestCount: 1,
        touchedAt: now(),
      },
    ],
    billingCreditPayments: payments,
  };
  const schema = {
    billingAccounts: { fields: { plan: { type: "string" } } },
    billingWallets: { fields: {} },
    billingCreditPayments: { fields: {} },
  } as const;
  const source = { findMany: async <T>({ model }: { model: string }) => rows[model] as T[] };
  const convert = (facts: (typeof fact)[] = []) => convertBilling(source, schema, adapter, now(), facts);
  return { convert, adapter, plugin, userId, fact, payments, hold };
}
test("a converted purchase retains counters, reservations and the payment reference", async () => {
  const { convert, adapter, plugin, userId, fact, hold } = await fixture();
  await convert([fact]);
  expect((await plugin.subscriptions.get(userId)).plan).toBe("pro");
  expect(await plugin.credits.balance(userId)).toMatchObject({ available: 125, reservedCredits: 10 });
  expect((await plugin.credits.purchase(userId, "pack", 40)).applied).toBe(false);
  expect((await plugin.credits.release(userId, hold)).available).toBe(135);
  expect(
    await adapter.findOne({ model: "billingPeriods", where: [{ field: "userId", value: userId }] }),
  ).toMatchObject({ requestCount: 1, creditsConsumed: 5, quota: 100 });
  await expect(convert([fact])).rejects.toThrow("empty target");
});
test("conversion refuses missing evidence and rolls back a partially imported ledger", async () => {
  const { convert, adapter, fact, payments } = await fixture();
  await expect(convert()).rejects.toThrow("verified subscription");
  payments[0]!.pending = true;
  await expect(convert([fact])).rejects.toThrow("pending purchases");
  payments[0]!.pending = false;
  payments.push(payments[1]!);
  await expect(convert([fact])).rejects.toThrow();
  for (const model of ["billingPeriods", "billingPayments"]) expect(await adapter.count({ model })).toBe(0);
  payments.pop();
  await convert([fact]);
  expect(await adapter.count({ model: "billingPayments" })).toBe(2);
});

/* Access granted locally has an expiry but no provider transaction. */
test("local access survives cutover until its exact expiry without a receipt or a refill", async () => {
  const { now, advance } = clock();
  const plugin = billing({
    catalog: { subscriptions: { pro: { credits: 100, revenuecat: { ios: "month", android: "month" } } } },
    providers: {
      revenuecat: { environment: "SANDBOX", entitlement: "paid", apiKey: "test", webhookToken: token },
    },
    credits: { now },
  });
  const { adapter, user } = await setup([plugin]);
  const { id: userId } = await user();
  const expires = new Date(+now() + 1000);
  const local = {
    id: "local",
    userId,
    plan: "pro",
    planExpiresAt: expires,
    subscriptionId: null,
    subscriptionSource: null,
  };
  const rows: Record<string, unknown[]> = {
    billingAccounts: [local],
    billingWallets: [
      {
        userId,
        periodId: null,
        periodExpiresAt: null,
        periodCredits: 0,
        permanentCredits: 40,
        reservedCredits: 0,
        touchedAt: now(),
      },
    ],
  };
  const source = { findMany: async <T>({ model }: { model: string }) => rows[model] as T[] };
  const schema = {
    billingAccounts: { fields: { plan: { type: "string" } } },
    billingWallets: { fields: {} },
  } as const;
  rows.billingAccounts = [{ ...local, subscriptionSource: "ios" }];
  await expect(convertBilling(source, schema, adapter, now())).rejects.toThrow("verified subscription");
  rows.billingAccounts = [local];
  await convertBilling(source, schema, adapter, now());
  expect(await plugin.subscriptions.get(userId)).toEqual({
    plan: "pro",
    planExpiresAt: expires,
    subscriptionSource: null,
  });
  expect(await adapter.count({ model: "billingPayments" })).toBe(0);
  expect(await plugin.credits.balance(userId)).toMatchObject({ available: 40, periodCredits: 0 });
  advance(1000);
  expect((await plugin.subscriptions.get(userId)).plan).toBe("free");
  expect((await plugin.credits.balance(userId)).available).toBe(40);
});
