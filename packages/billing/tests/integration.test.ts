import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { customSession, jwt } from "better-auth/plugins";
import { expect, test } from "bun:test";
import { billing as createBilling } from "../src/index.js";
import { configure } from "../src/plugin.js";
import { clock, setup, token, postgres, sessionStorage } from "../../../tests/helpers.js";

function mobile(credits: number, wallet?: import("../src/index.js").CreditOptions) {
  let lookups = 0;
  const { plugin, sync } = configure({
    credits: wallet,
    catalog: {
      subscriptions: {
        pro: { credits, revenuecat: { ios: "pro_monthly", android: "pro_monthly" } },
        plus: { credits: credits ? 10 : 0, revenuecat: { ios: "plus_monthly", android: "plus_monthly" } },
      },
    },
    providers: {
      revenuecat: {
        entitlement: "paid",
        apiKey: "test",
        environment: "SANDBOX",
        webhookToken: token,
        fetch: async () => {
          lookups++;
          return Response.json({ subscriber: { entitlements: {}, subscriptions: {} } });
        },
      },
    },
  });
  return { plugin, sync: sync!, lookups: () => lookups };
}

test("plans require a provider", () => {
  expect(() => configure({ catalog: { subscriptions: { pro: { credits: 10 } } }, providers: {} })).toThrow(
    "Expected Stripe or RevenueCat",
  );
});

test("subscription reads are typed, scoped to the session and separate from the profile", async () => {
  const { plugin: billing, sync } = mobile(50, { serviceToken: token });
  const wallet = billing.credits!;
  const tokens = jwt({
    jwt: {
      audience: "example-api",
      expirationTime: "5m",
      definePayload: ({ user }) => billing.claims!(user),
    },
  });
  const { request, auth, adapter } = await setup([billing, tokens]);
  const signup = await request("/sign-up/email", {
    email: "user@example.org",
    name: "Test",
    password: "testing-123",
    plan: "pro",
  });
  const cookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(signup.status).toBe(200);
  const headers = new Headers({ cookie });
  const current = await auth.api.getSession({ headers });
  expect(current!.user).not.toHaveProperty("plan");
  expect((await request("/billing/subscription")).status).toBe(401);
  const subscription = () => auth.api.getSubscription!({ headers });
  const plan: "free" | "plus" | "pro" = (await subscription()).plan;
  // @ts-expect-error Only the configured plans are valid.
  const impossible: "other" = plan;
  void impossible;
  expect(plan).toBe("free");
  expect(billing.schema).not.toHaveProperty("user");
  expect(await adapter.count({ model: "billingAccounts" })).toBe(0);
  const userId = current!.user.id;
  const expiresAt = new Date(Date.now() + 90000);
  await sync(userId, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    expiresAt,
    period: { id: "p1", paidPlan: "pro" },
  }));
  const attempt = await request(
    "/update-user",
    { name: "Renamed", plan: "free", planExpiresAt: null },
    { cookie },
  );
  expect(attempt.status).toBe(200);
  const next = await auth.api.getSession({ headers });
  expect(next!.user.name).toBe("Renamed");
  expect(next!.user).not.toHaveProperty("plan");
  expect(await subscription()).toEqual({ plan: "pro", planExpiresAt: expiresAt, subscriptionSource: "ios" });
  expect((await wallet.balance(userId)).available).toBe(50);
  const signed = await auth.api.getToken({ headers });
  const verified = await auth.api.verifyJWT({ body: { token: signed.token } });
  expect(verified.payload).toMatchObject({
    sub: userId,
    plan: "pro",
    planExpiresAt: expiresAt.toISOString(),
    aud: "example-api",
  });
  expect(verified.payload).not.toHaveProperty("available");
  await sync(userId, "revenuecat", async () => null);
  expect((await subscription()).plan).toBe("free");
  const refreshed = await auth.api.getToken({ headers });
  expect((await auth.api.verifyJWT({ body: refreshed })).payload).toMatchObject({
    plan: "free",
    planExpiresAt: null,
  });
  expect((await wallet.balance(userId)).available).toBe(0);
});

test("native deferred refresh still supports GET and POST with subscriptions", async () => {
  const { plugin } = mobile(0);
  const { request, adapter } = await setup([plugin], undefined, { session: { deferSessionRefresh: true } });
  const signup = await request("/sign-up/email", {
    name: "Test",
    email: "one@example.org",
    password: "local-only",
  });
  const { user } = await signup.json();
  const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  const where = [{ field: "userId", value: user.id }];
  const expiresAt = new Date(Date.now() + 60_000);
  await adapter.update({ model: "session", where, update: { expiresAt } });
  const before = await (await request("/get-session", undefined, headers)).json();
  expect(before.needsRefresh).toBe(true);
  expect(before.user).not.toHaveProperty("plan");
  const refreshed = await request("/get-session", {}, headers);
  expect(refreshed.status).toBe(200);
  expect(Date.parse((await refreshed.json()).session.expiresAt)).toBeGreaterThan(+expiresAt);
  expect(await adapter.count({ model: "billingAccounts" })).toBe(0);
});

test("an application custom session owns its fields in either plugin order", async () => {
  for (const first of [true, false]) {
    const { plugin } = mobile(0);
    const app = customSession(async ({ user, session }) => ({
      user: { ...user, plan: "app-plan" },
      session,
    }));
    const { request } = await setup(first ? [plugin, app] : [app, plugin]);
    const signup = await request("/sign-up/email", {
      name: "Test",
      email: "test@example.org",
      password: "local-only",
    });
    const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
    expect((await (await request("/get-session", undefined, headers)).json()).user.plan).toBe("app-plan");
    expect((await (await request("/billing/subscription", undefined, headers)).json()).plan).toBe("free");
  }
});

test("out-of-order snapshots cannot overwrite a newer sync", async () => {
  const time = clock();
  const { plugin: billing, sync } = mobile(20, { now: time.now });
  const wallet = billing.credits!;
  const { user } = await setup([billing]);
  const { id } = await user();
  const pro = {
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    expiresAt: new Date(+time.now() + 30000),
    period: { id: "first", paidPlan: "pro" },
  } as const;
  await expect(
    sync(id, "revenuecat", async () => {
      await sync(id, "revenuecat", async () => pro);
      return null;
    }),
  ).rejects.toThrow("CONFLICT");
  expect((await wallet.balance(id)).available).toBe(20);
});

test("balance is scoped to the current session, mutation endpoints require the server token", async () => {
  const plugin = createBilling({ credits: { initialCredits: 10, serviceToken: token } });
  const wallet = plugin.credits;
  const { request, adapter } = await setup([plugin]);
  const signup = await request("/sign-up/email", {
    email: "user@example.org",
    name: "Test",
    password: "testing-123",
  });
  const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
  const {
    user: { id: userId },
  } = (await signup.json()) as { user: { id: string } };
  const headers = { authorization: "Bearer " + token };
  const op = { userId, operationId: Bun.randomUUIDv7() };
  const debit = { ...op, amount: 6 };
  expect((await request("/credits/balance")).status).toBe(401);
  expect((await request("/credits/reserve", debit, { cookie })).status).toBe(401);
  expect(
    (await request("/credits/reserve", debit, { authorization: "Bearer " + "x".repeat(token.length) }))
      .status,
  ).toBe(401);
  expect((await request("/credits/reserve", { ...debit, amount: -1 }, headers)).status).toBe(400);
  expect((await request("/credits/reserve", { ...debit, other: 0 }, headers)).status).toBe(400);
  expect(await adapter.count({ model: "billingUsage" })).toBe(0);
  expect((await request("/credits/reserve", debit, headers)).status).toBe(200);
  const response = await request("/credits/balance?userId=other", undefined, { cookie });
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toMatchObject({
    available: 4,
  });
  expect(
    (await request("/credits/consume", { ...debit, operationId: Bun.randomUUIDv7() }, headers)).status,
  ).toBe(409);
  expect((await request("/credits/settle", { ...op, actual: 3 }, headers)).status).toBe(200);
  expect((await request("/credits/release", op, headers)).status).toBe(409);
  expect(
    (await request("/credits/release", { ...op, operationId: Bun.randomUUIDv7() }, headers)).status,
  ).toBe(404);
  expect((await wallet.balance(userId)).available).toBe(7);
  expect((await request("/credits/purchase", debit, headers)).status).toBe(404);
  await adapter.deleteMany({ model: "session", where: [{ field: "userId", value: userId }] });
  expect((await request("/credits/balance", undefined, { cookie })).status).toBe(401);
});

test("credit endpoints reject invalid and expired operation IDs before spending", async () => {
  const time = clock();
  const plugin = createBilling({ credits: { now: time.now, initialCredits: 10, serviceToken: token } });
  const { request, user } = await setup([plugin]);
  const { id: userId } = await user();
  const headers = { authorization: "Bearer " + token };
  const debit = { userId, amount: 3, operationId: time.operationId() };
  expect((await request("/credits/reserve", { ...debit, operationId: "job" }, headers)).status).toBe(400);
  expect(
    (await request("/credits/release", { userId, operationId: crypto.randomUUID() }, headers)).status,
  ).toBe(400);
  time.advance(24 * 3_600_000);
  const expired = await request("/credits/consume", debit, headers);
  expect(expired.status).toBe(409);
  expect(await expired.json()).toMatchObject({ code: "OPERATION_EXPIRED" });
  expect((await plugin.credits.balance(userId)).available).toBe(10);
});

test("internal endpoints are closed when the service token is omitted", async () => {
  const { request } = await setup([createBilling({ credits: {} })]);
  expect(
    (
      await request(
        "/credits/consume",
        { userId: "1", operationId: Bun.randomUUIDv7(), amount: 1 },
        { authorization: "Bearer undefined" },
      )
    ).status,
  ).toBe(401);
});

test("deleting an owner removes billing state and detaches payment receipts", async () => {
  const { plugin, sync } = mobile(50);
  const { adapter, user } = await setup([plugin]);
  const { id } = await user();
  await sync(id, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    expiresAt: new Date(Date.now() + 60_000),
    period: { id: "p1", paidPlan: "pro" },
  }));
  await plugin.credits!.reserve(id, Bun.randomUUIDv7(), 10);
  await adapter.delete({ model: "user", where: [{ field: "id", value: id }] });
  for (const model of ["billingAccounts", "billingPeriods", "billingUsage"])
    expect(await adapter.count({ model })).toBe(0);
  expect(
    await adapter.findOne({
      model: "billingPayments",
      where: [{ field: "reference", value: "p1" }],
    }),
  ).toMatchObject({ userId: null });
});

test("a conflicting grant rolls back the plan update too", async () => {
  const { plugin: billing, sync } = mobile(20, {});
  const wallet = billing.credits!;
  const { user, adapter } = await setup([billing]);
  const first = await user(),
    second = await user("other@example.org");
  const snapshot = async () =>
    ({
      source: "ios",
      subscriptionId: "one",
      plan: "pro",
      expiresAt: new Date(Date.now() + 300000),
      period: { id: "same", paidPlan: "pro" },
    }) as const;
  await sync(first.id, "revenuecat", snapshot);
  await expect(sync(second.id, "revenuecat", snapshot)).rejects.toThrow("CONFLICT");
  expect(
    await adapter.findOne({ model: "billingPeriods", where: [{ field: "userId", value: second.id }] }),
  ).toBeNull();
  expect((await billing.subscriptions!.get(second.id)).plan).toBe("free");
  expect((await wallet.balance(second.id)).available).toBe(0);
});

test.skipIf(!!postgres)(
  "reopening a wallet preserves reservations, refunds and negative balances",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "betterlens-restart-"));
    const file = join(dir, "test.sqlite");
    try {
      const db = new Database(file);
      const plugin = createBilling({ credits: { initialCredits: 5 } });
      const wallet = plugin.credits;
      const { user } = await setup([plugin], db);
      const { id } = await user();
      await wallet.purchase(id, "sale", 10);
      const op = Bun.randomUUIDv7();
      await wallet.reserve(id, op, 12);
      await wallet.refund(id, "sale");
      db.close();
      const reopened = new Database(file);
      try {
        const next = createBilling({ credits: { initialCredits: 5 } });
        const after = next.credits;
        await setup([next], reopened);
        expect(await after.purchase(id, "sale", 10)).toMatchObject({ applied: false, available: -7 });
        expect(await after.refund(id, "sale")).toMatchObject({ applied: false, available: -7 });
        expect((await after.settle(id, op, 7)).available).toBe(-2);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("JWT claims ignore old plan data on the supplied user", async () => {
  const { plugin: billing, sync } = mobile(0);
  const { user } = await setup([billing]);
  const { id } = await user();
  const expiresAt = new Date(Date.now() + 300000);
  await sync(id, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    expiresAt,
  }));
  expect(await billing.claims!({ id })).toEqual({
    plan: "pro",
    subscriptionSource: "ios",
    planExpiresAt: expiresAt.toISOString(),
  });
  const stale = { id, plan: "pro", planExpiresAt: expiresAt };
  await sync(id, "revenuecat", async () => null);
  expect(await billing.claims!(stale)).toEqual({
    subscriptionSource: null,
    plan: "free",
    planExpiresAt: null,
  });
});

test("revocation and late extension resume only the unused part of the same paid period", async () => {
  const time = clock();
  const { plugin: billing, sync } = mobile(100, { now: time.now });
  const wallet = billing.credits!;
  const { user } = await setup([billing]);
  const { id } = await user();
  await wallet.purchase(id, "pack", 5);
  const current = async () =>
    ({
      source: "ios",
      subscriptionId: "one",
      plan: "pro",
      period: { id: "paid", paidPlan: "pro" },
      expiresAt: new Date(+time.now() + 30000),
    }) as const;
  await sync(id, "revenuecat", current);
  await wallet.consume(id, time.operationId(), 30);
  const held = time.operationId();
  await wallet.reserve(id, held, 20);
  await sync(id, "revenuecat", async () => null);
  expect((await wallet.settle(id, held, 5)).available).toBe(5);
  await sync(id, "revenuecat", current);
  expect((await wallet.balance(id)).periodCredits).toBe(65);
  time.advance(30000);
  expect((await wallet.balance(id)).available).toBe(5);
  await expect(wallet.consume(id, time.operationId(), 6)).rejects.toThrow("INSUFFICIENT_CREDITS");
  await sync(id, "revenuecat", current);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 65, permanentCredits: 5 });
});

test("current paid period wins over longer expiry and trials cannot spend the previous plan", async () => {
  const { plugin: billing, sync } = mobile(50, {});
  const wallet = billing.credits!;
  const { user } = await setup([billing]);
  const { id } = await user();
  const expiresAt = new Date(Date.now() + 90000);
  await sync(id, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    period: { id: "old", paidPlan: "pro" },
    expiresAt: new Date(+expiresAt + 100000),
  }));
  const op = Bun.randomUUIDv7();
  await wallet.reserve(id, op, 15);
  await sync(id, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "plus",
    period: { id: "new", paidPlan: "plus" },
    expiresAt,
  }));
  expect(await wallet.release(id, op)).toMatchObject({ available: 10, periodExpiresAt: expiresAt });
  await sync(id, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    expiresAt,
  }));
  expect((await wallet.balance(id)).available).toBe(0);
});

for (const cache of ["cookieCache", "secondaryStorage"]) {
  test(cache + " respects plan changes on the same session and in new JWTs", async () => {
    const { plugin, sync } = mobile(0);
    const tokens = jwt({ jwt: { definePayload: ({ user }) => plugin.claims!(user) } });
    const appSession = customSession(async ({ user, session }) => ({
      user: { ...user, ...(await plugin.subscriptions!.get(user.id)) },
      session,
    }));
    const { store, secondaryStorage } = sessionStorage();
    const { auth, request } = await setup(
      [plugin, tokens, appSession],
      undefined,
      cache === "cookieCache" ? { session: { cookieCache: { enabled: true } } } : { secondaryStorage },
    );
    const signup = await request("/sign-up/email", {
      name: "Test",
      email: "test@example.org",
      password: "testing-123",
    });
    const cookie = signup.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const headers = new Headers({ cookie });
    const session = async () => (await auth.api.getSession({ headers }))!;
    const first = await session();
    if (cache === "cookieCache") expect(cookie).toContain("session_data=");
    else expect(store.has(first.session.token)).toBe(true);
    expect(first.user.plan).toBe("free");

    const id = first.user.id;
    await sync(id, "revenuecat", async () => ({
      source: "ios",
      subscriptionId: "one",
      plan: "pro",
      expiresAt: new Date(Date.now() + 60000),
    }));
    expect((await session()).user.plan).toBe("pro");
    const paid = await auth.api.getToken({ headers });
    expect((await auth.api.verifyJWT({ body: paid })).payload?.plan).toBe("pro");

    await sync(id, "revenuecat", async () => null);
    const next = await session();
    expect(next.session.id).toBe(first.session.id);
    expect(next.user).toMatchObject({ plan: "free", planExpiresAt: null, subscriptionSource: null });
    const fresh = await auth.api.getToken({ headers });
    expect((await auth.api.verifyJWT({ body: fresh })).payload?.plan).toBe("free");
    expect((await auth.api.verifyJWT({ body: paid })).payload?.plan).toBe("pro");
  });
}

test("subscription, newly issued JWT and wallet expire together without a webhook", async () => {
  const time = clock();
  const { plugin: billing, sync, lookups } = mobile(50, { now: time.now });
  const wallet = billing.credits!;
  const tokens = jwt({ jwt: { definePayload: ({ user }) => billing.claims!(user) } });
  const { request, auth } = await setup([billing, tokens]);
  const signup = await request("/sign-up/email", {
    name: "Test",
    email: "user@example.com",
    password: "testing-123",
  });
  const headers = new Headers({ cookie: signup.headers.get("set-cookie")!.split(";")[0]! });
  const {
    user: { id },
  } = (await auth.api.getSession({ headers }))!;
  const subscription = () => auth.api.getSubscription!({ headers });
  await wallet.purchase(id, "pack", 5);
  await sync(id, "revenuecat", async () => ({
    source: "ios",
    subscriptionId: "one",
    plan: "pro",
    expiresAt: new Date(+time.now() + 30000),
    period: { id: "p", paidPlan: "pro" },
  }));
  expect((await subscription()).plan).toBe("pro");
  time.advance(30000);
  const response = await request("/get-session", undefined, { cookie: headers.get("cookie")! });
  expect((await response.json()).user).not.toHaveProperty("plan");
  const token = response.headers.get("set-auth-jwt")!;
  expect((await auth.api.verifyJWT({ body: { token } })).payload?.plan).toBe("free");
  expect(await subscription()).toMatchObject({ plan: "free", planExpiresAt: null });
  const body = await auth.api.getToken({ headers });
  expect((await auth.api.verifyJWT({ body })).payload).toMatchObject({ plan: "free", planExpiresAt: null });
  expect(lookups()).toBe(0);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 5 });
  expect(lookups()).toBe(0);
});
