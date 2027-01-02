import { jwt } from "better-auth/plugins";
import { expect, test } from "bun:test";
import { billing as createBilling } from "../src/index.js";
import { clock, setup, token } from "../../../tests/helpers.js";

async function fixture(initialCredits = 0, environment: "SANDBOX" | "PRODUCTION" = "SANDBOX") {
  const time = clock();
  const config = {
    subscriptions: {
      pro: { credits: 100, revenuecat: { ios: "monthly", android: "monthly" } },
      plus: { credits: 40, revenuecat: { ios: "basic", android: "monthly:basic" } },
      basic: { credits: 0, revenuecat: { ios: "access", android: "monthly:access" } },
    },
    packs: { small: { credits: 30, revenuecat: { ios: "pack", android: "pack" } } },
  };
  const current = {
    store: "app_store",
    store_transaction_id: "one" as string | number,
    is_sandbox: true,
    purchase_date: time.now().toISOString(),
    expires_date: new Date(+time.now() + 300000).toISOString(),
    period_type: "normal",
    price: { amount: 4.99 } as { amount: number } | null,
    refunded_at: null as string | null,
  };
  const subscriber = {
    entitlements: { paid: { product_identifier: "monthly" } },
    subscriptions: { monthly: current },
  };
  let calls = 0;
  let status = 200;
  let destination: string | undefined;
  const billing = createBilling({
    catalog: config,
    credits: { initialCredits, now: time.now, reservationTimeoutSeconds: 30 },
    providers: {
      revenuecat: {
        entitlement: "paid",
        apiKey: "local_test",
        webhookToken: token,
        userPrefix: "demo:",
        environment,
        fetch: async (url, init) => {
          calls++;
          const base = "https://api.revenuecat.com/v1/subscribers/demo%3A";
          expect(init.headers).toEqual({ authorization: "Bearer local_test" });
          if (destination && url !== base + destination) {
            return Response.json({ subscriber: { entitlements: {}, subscriptions: {} } });
          }
          expect(url).toBe(base + (destination ?? id));
          return Response.json({ subscriber }, { status });
        },
      },
    },
  });
  const wallet = billing.credits;
  const provider = billing.revenuecat;
  const tokens = jwt({ jwt: { definePayload: ({ user }) => billing.claims(user) } });
  const { request, adapter, user, auth } = await setup([billing, tokens]);
  const signup = await request("/sign-up/email", {
    name: "Test",
    email: "customer@example.org",
    password: "local-only",
  });
  const headers = new Headers({ cookie: signup.headers.get("set-cookie")!.split(";")[0]! });
  const {
    user: { id },
  } = (await auth.api.getSession({ headers: new Headers(headers) }))!;
  const readPlan = () => billing.subscriptions.get(id);
  function send(type: string, extras: Record<string, unknown> = {}, auth = token) {
    return request(
      "/revenuecat/webhook",
      {
        event: {
          type,
          event_timestamp_ms: +time.now(),
          environment: "SANDBOX",
          app_user_id: "demo:" + id,
          ...extras,
        },
      },
      { authorization: "Bearer " + auth },
    );
  }
  const plan = async (userId = id) => (await billing.subscriptions.get(userId)).plan;
  return {
    apiPlan: () => auth.api.getSubscription({ headers }),
    jwtPlan: async () => {
      const body = await auth.api.getToken({ headers });
      return (await auth.api.verifyJWT({ body })).payload?.plan;
    },
    balance: async () =>
      (await request("/credits/balance", undefined, { cookie: headers.get("cookie")! })).json(),
    id,
    wallet,
    time,
    provider,
    current,
    subscriber,
    send,
    plan,
    calls: () => calls,
    readPlan,
    billing,
    adapter,
    transferTo: async (email: string) => (destination = (await user(email)).id),
    fail: () => {
      status = 503;
    },
  };
}

test("RevenueCat authenticates requests and scopes environment and app before lookup", async () => {
  const { send, calls, id } = await fixture();
  expect((await send("RENEWAL", {}, "wrong")).status).toBe(401);
  expect((await send("TEST", { is_family_share: null })).status).toBe(200);
  expect((await send("RENEWAL", { environment: "PRODUCTION" })).status).toBe(200);
  expect((await send("RENEWAL", { app_user_id: "other:" + id })).status).toBe(200);
  await send("TRANSFER", { transferred_from: ["other:" + id], transferred_to: ["$RCAnonymousID:abc"] });
  await send("TRANSFER", {
    environment: "PRODUCTION",
    transferred_from: ["demo:" + id],
    transferred_to: ["demo:x"],
  });
  const ambiguous = { app_user_id: "$RCAnonymousID:abc", aliases: ["demo:" + id, "demo:other"] };
  expect((await send("RENEWAL", ambiguous)).status).toBe(409);
  expect(calls()).toBe(0);
});

test("unrelated RevenueCat events do not contact the provider or create billing records", async () => {
  const { send, calls, adapter } = await fixture();
  expect((await send("UNRELATED_EVENT")).status).toBe(200);
  expect(calls()).toBe(0);
  expect(await adapter.count({ model: "billingAccounts" })).toBe(0);
  expect(await adapter.count({ model: "billingPeriods" })).toBe(0);
});

test("RevenueCat reads current entitlement, respects cancellation through expiry and deduplicates renewals", async () => {
  const { id, wallet, provider, time, send, plan, current } = await fixture();
  expect((await send("INITIAL_PURCHASE")).status).toBe(200);
  expect(await plan()).toBe("pro");
  await wallet.consume(id, time.operationId(), 25);
  await provider.refresh(id);
  expect((await send("CANCELLATION")).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(75);
  time.advance(300000);
  current.purchase_date = time.now().toISOString();
  current.expires_date = new Date(+time.now() + 300000).toISOString();
  current.store_transaction_id = "two";
  expect((await send("RENEWAL")).status).toBe(200);
  await wallet.consume(id, time.operationId(), 10);
  expect((await send("EXPIRATION")).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(90);
  time.advance(300000);
  expect((await send("EXPIRATION")).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
  Object.assign(current, { grace_period_expires_date: new Date(+time.now() + 30000).toISOString() });
  expect((await send("BILLING_ISSUE")).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(90);
  time.advance(30000);
  expect((await wallet.balance(id)).available).toBe(0);
});

for (const store of ["app_store", "play_store"]) {
  test(store + " price increases keep the same plan and renew the allowance once", async () => {
    const { id, wallet, current, time, send, plan } = await fixture();
    const android = store === "play_store";
    const product_id = android ? "monthly:basic" : "monthly";
    Object.assign(current, { store, product_plan_identifier: android ? "basic" : null });
    const allowance = android ? 40 : 100;
    for (const price of [10, 15]) {
      const event = { store: store.toUpperCase(), product_id, transaction_id: "tx_" + price, price };
      current.store_transaction_id = event.transaction_id;
      current.purchase_date = time.now().toISOString();
      current.expires_date = new Date(+time.now() + 300000).toISOString();
      current.price = { amount: price };
      const type = price === 10 ? "INITIAL_PURCHASE" : "RENEWAL";
      expect((await send(type, event)).status).toBe(200);
      expect(await plan()).toBe(android ? "plus" : "pro");
      expect((await wallet.balance(id)).available).toBe(allowance);
      await wallet.consume(id, time.operationId(), 5);
      expect((await send(type, event)).status).toBe(200);
      expect((await wallet.balance(id)).available).toBe(allowance - 5);
      time.advance(300000);
    }
  });
}

test("App Store numeric transaction IDs and Play base plan IDs resolve to stable paid periods", async () => {
  const { id, wallet, current, provider, plan, send, time } = await fixture();
  current.store_transaction_id = 1000000652379790;
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 10);
  current.store_transaction_id = "1000000652379790";
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(90);
  Object.assign(current, {
    store: "play_store",
    store_transaction_id: "GPA.123..1",
    product_plan_identifier: "basic",
    price: null,
  });
  expect(
    (
      await send("RENEWAL", {
        product_id: "monthly:basic",
        store: "PLAY_STORE",
        transaction_id: "GPA.123..1",
        price: 4.99,
      })
    ).status,
  ).toBe(200);
  expect(await plan()).toBe("plus");
  expect((await wallet.balance(id)).available).toBe(40);
});

test("an unknown Play base plan cannot inherit the bare product allowance", async () => {
  const { current, send, plan, wallet, id } = await fixture();
  Object.assign(current, { store: "play_store", product_plan_identifier: "unknown" });
  expect(
    (
      await send("RENEWAL", {
        product_id: "monthly:unknown",
        store: "PLAY_STORE",
        transaction_id: "one",
        price: 5,
      })
    ).status,
  ).toBe(503);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
});

test("trial grants access only, refund reversal restores the unspent portion once", async () => {
  const { id, wallet, time, current, provider, send, plan } = await fixture();
  current.period_type = "trial";
  await provider.refresh(id);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(0);
  current.period_type = "normal";
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 30);
  current.refunded_at = time.now().toISOString();
  await provider.refresh(id);
  expect((await wallet.balance(id)).periodCredits).toBe(0);
  const payment = { transaction_id: "one", store: "APP_STORE", product_id: "monthly" };
  const refund = { ...payment, cancel_reason: "CUSTOMER_SUPPORT", event_timestamp_ms: +time.now() };
  expect((await send("CANCELLATION", refund)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
  time.advance(1);
  current.refunded_at = null;
  expect((await send("REFUND_REVERSED", payment)).status).toBe(200);
  expect((await send("CANCELLATION", refund)).status).toBe(200);
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(70);
});

test("a paid resubscription after cancellation and refund starts a fresh month", async () => {
  const { id, wallet, time, current, send, plan } = await fixture();
  const day = 86_400_000;
  const purchase = { transaction_id: "one", store: "APP_STORE", product_id: "monthly", price: 4.99 };
  current.expires_date = new Date(+time.now() + 30 * day).toISOString();
  expect((await send("INITIAL_PURCHASE", purchase)).status).toBe(200);
  await wallet.consume(id, time.operationId(), 70);

  time.advance(day);
  await send("CANCELLATION", purchase);
  expect((await wallet.balance(id)).available).toBe(30);
  current.refunded_at = time.now().toISOString();
  const refund = { ...purchase, cancel_reason: "CUSTOMER_SUPPORT", event_timestamp_ms: +time.now() };
  expect((await send("CANCELLATION", refund)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);

  time.advance(day);
  current.refunded_at = null;
  current.store_transaction_id = "two";
  current.purchase_date = time.now().toISOString();
  current.expires_date = new Date(+time.now() + 30 * day).toISOString();
  expect((await send("INITIAL_PURCHASE", { ...purchase, transaction_id: "two" })).status).toBe(200);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(100);
  await wallet.consume(id, time.operationId(), 10);
  expect((await send("CANCELLATION", refund)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(90);
});

test("pack quantities use one store transaction, including an anonymous user with a scoped alias", async () => {
  const { id, wallet, send } = await fixture();
  const pack = {
    app_user_id: "$RCAnonymousID:abc",
    aliases: ["other:123", "demo:" + id],
    transaction_id: "topup",
    product_id: "pack",
    store: "APP_STORE",
    price: null,
    price_in_purchased_currency: 10,
    quantity: 2,
  };
  expect((await send("NON_RENEWING_PURCHASE", pack)).status).toBe(200);
  await send("NON_RENEWING_PURCHASE", pack);
  expect((await wallet.balance(id)).available).toBe(60);
  expect((await send("NON_RENEWING_PURCHASE", { ...pack, transaction_id: "bad", quantity: 0 })).status).toBe(
    400,
  );
  await send("NON_RENEWING_PURCHASE", { ...pack, transaction_id: "unknown", product_id: "other" });
  await send("NON_RENEWING_PURCHASE", { ...pack, transaction_id: "single", quantity: undefined, price: 5 });
  expect((await wallet.balance(id)).available).toBe(90);
});

test("RevenueCat changes access without moving credits or reissuing a purchase", async () => {
  const { id, wallet, provider, send, transferTo, plan, time, current, adapter } = await fixture();
  await provider.refresh(id);
  await wallet.purchase(id, "pack", 10);
  await wallet.consume(id, time.operationId(), 20);
  await wallet.reserve(id, time.operationId(), 30);
  const second = await transferTo("second@example.org");
  const third = await transferTo("third@example.org");
  const notify = (from: string, to: string) =>
    send("TRANSFER", {
      app_user_id: undefined,
      environment: undefined,
      transferred_from: ["demo:" + from, "$RCAnonymousID:abc", "demo:deleted"],
      transferred_to: ["demo:" + to],
    });
  expect((await notify(id, second)).status).toBe(200);
  expect((await notify(second, third)).status).toBe(200);
  expect(await Promise.all([id, second, third].map(plan))).toEqual(["free", "free", "pro"]);
  expect(await wallet.balance(id)).toMatchObject({ available: 10, reservedCredits: 30 });
  expect((await wallet.balance(third)).available).toBe(0);
  time.advance(30000);
  await Promise.all([notify(id, second), wallet.balance(id)]);
  expect(await wallet.balance(id)).toMatchObject({ available: 10, reservedCredits: 0 });
  await adapter.delete({ model: "user", where: [{ field: "id", value: id }] });
  await provider.refresh(third);
  expect((await wallet.balance(third)).available).toBe(0);
  current.store_transaction_id = "next";
  current.purchase_date = time.now().toISOString();
  await provider.refresh(third);
  expect((await wallet.balance(third)).available).toBe(100);
});

test("malformed or failed RevenueCat lookup never clears a valid local subscription", async () => {
  const { id, wallet, current, subscriber, provider, send, plan, fail } = await fixture();
  await provider.refresh(id);
  current.is_sandbox = false;
  expect((await send("RENEWAL")).status).toBeGreaterThanOrEqual(400);
  current.is_sandbox = true;
  subscriber.entitlements.paid.product_identifier = "missing";
  expect((await send("RENEWAL")).status).toBeGreaterThanOrEqual(400);
  fail();
  expect((await send("RENEWAL")).status).toBeGreaterThanOrEqual(400);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(100);
});

test("missing and zero prices grant access only until the matching payment is confirmed", async () => {
  const { id, wallet, provider, send, current, plan, adapter } = await fixture();
  current.price = null;
  await provider.refresh(id);
  expect(await plan()).toBe("pro");
  const purchase = { store: "APP_STORE", transaction_id: "one", price: 5 };
  await send("RENEWAL", { ...purchase, transaction_id: "old" });
  expect(await adapter.count({ model: "billingPayments" })).toBe(0);
  expect((await wallet.balance(id)).available).toBe(0);
  await send("RENEWAL", purchase);
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(100);
  current.price = { amount: 0 };
  current.store_transaction_id = "free";
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(0);
});

test("RevenueCat records the confirmed zero-credit subscription and skips unrelated products", async () => {
  const { current, send, adapter, plan, provider, id, time } = await fixture();
  Object.assign(current, { store: "play_store", product_plan_identifier: "access" });
  for (const product_id of ["unrelated", "monthly:access"]) {
    const event = {
      product_id,
      store: "PLAY_STORE",
      transaction_id: product_id,
      price: 5,
      purchased_at_ms: +time.now() - 600000,
      expiration_at_ms: +time.now() - 300000,
    };
    expect((await send("RENEWAL", event)).status).toBe(200);
    expect((await send("CANCELLATION", { ...event, price: -5 })).status).toBe(200);
    expect((await send("REFUND_REVERSED", event)).status).toBe(200);
  }
  expect(await plan()).toBe("basic");
  current.refunded_at = time.now().toISOString();
  await provider.refresh(id);
  expect(await plan()).toBe("free");
  expect(await adapter.count({ model: "billingPayments" })).toBe(1);
});

test("RevenueCat keeps a refund before purchase and recognizes a receipt without its product ID", async () => {
  const { send, adapter, wallet, id, current, time } = await fixture();
  current.price = null;
  const event = { product_id: "pack", store: "APP_STORE", transaction_id: "early" };
  expect((await send("CANCELLATION", { ...event, price: -5 })).status).toBe(200);
  expect((await send("NON_RENEWING_PURCHASE", { ...event, price: 5 })).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  time.advance(1);
  expect((await send("REFUND_REVERSED", { ...event, product_id: undefined })).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(30);
  expect(await adapter.count({ model: "billingPayments" })).toBe(1);
});

test("RevenueCat pack refunds and reversals adjust the same purchase without a subscriber lookup", async () => {
  const { id, wallet, send, time, calls } = await fixture();
  const pack = { product_id: "pack", transaction_id: "pack1", store: "APP_STORE", price: 5 };
  await send("NON_RENEWING_PURCHASE", pack);
  await wallet.consume(id, time.operationId(), 25);
  const refund = { ...pack, price: -5 };
  expect((await send("CANCELLATION", refund)).status).toBe(200);
  await send("CANCELLATION", refund);
  expect((await wallet.balance(id)).permanentCredits).toBe(-25);
  time.advance(1);
  expect((await send("REFUND_REVERSED", pack)).status).toBe(200);
  expect((await wallet.balance(id)).permanentCredits).toBe(5);
  expect(calls()).toBe(0);
});

test("a paid renewal survives a lagging subscriber lookup and follows the transaction RevenueCat returns", async () => {
  const { id, wallet, time, provider, send, current } = await fixture();
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 85);
  const event = { product_id: "monthly", transaction_id: "two", store: "APP_STORE", price: 4.99 };
  expect((await send("RENEWAL", event)).status).toBe(503);
  expect((await wallet.balance(id)).available).toBe(15);
  time.advance(300000);
  Object.assign(current, {
    store_transaction_id: "two",
    purchase_date: current.expires_date,
    expires_date: new Date(+time.now() + 600000).toISOString(),
    price: null,
  });
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(100);
  await wallet.consume(id, time.operationId(), 25);
  await send("RENEWAL", event);
  expect((await wallet.balance(id)).available).toBe(75);
});

test("RevenueCat refunds the original receipt and revokes the current holder's access", async () => {
  const { id, wallet, time, provider, send, transferTo, plan, current } = await fixture();
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 30);
  const second = await transferTo("other@example.org");
  expect(
    (
      await send("TRANSFER", {
        app_user_id: undefined,
        environment: undefined,
        transferred_from: ["demo:" + id],
        transferred_to: ["demo:" + second],
      })
    ).status,
  ).toBe(200);
  expect(await plan(second)).toBe("pro");
  current.refunded_at = time.now().toISOString();
  const response = await send("CANCELLATION", {
    app_user_id: "demo:" + second,
    transaction_id: "one",
    product_id: "monthly",
    store: "APP_STORE",
    cancel_reason: "CUSTOMER_SUPPORT",
    price: -4.99,
  });
  expect(response.status).toBe(200);
  await provider.refresh(second);
  expect(await plan(second)).toBe("free");
  expect((await wallet.balance(second)).available).toBe(0);
  expect((await wallet.balance(id)).available).toBe(0);
});

test("missing paid purchase keeps access, stores payment and retries until RevenueCat catches up", async () => {
  const { subscriber, current, send, readPlan, id, wallet, time, adapter } = await fixture();
  const sale = {
    product_id: "monthly",
    transaction_id: "one",
    store: "APP_STORE",
    price: 4.99,
    purchased_at_ms: +time.now(),
    expiration_at_ms: +time.now() + 300000,
  };
  const attached = subscriber.entitlements;
  Object.assign(subscriber, { entitlements: {} });
  expect((await send("INITIAL_PURCHASE", sale)).status).toBe(503);
  expect((await send("INITIAL_PURCHASE", sale)).status).toBe(503);
  expect(await adapter.count({ model: "billingPayments" })).toBe(1);
  expect((await readPlan()).plan).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
  subscriber.entitlements = attached;
  current.price = null;
  expect((await send("INITIAL_PURCHASE", sale)).status).toBe(200);
  expect((await readPlan()).plan).toBe("pro");
  await wallet.consume(id, time.operationId(), 25);
  expect((await send("INITIAL_PURCHASE", sale)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(75);
  Object.assign(subscriber, { entitlements: {} });
  expect((await send("RENEWAL", { ...sale, transaction_id: "next" })).status).toBe(503);
  expect((await readPlan()).plan).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(75);
});

test("early renewal preserves unused credits until the next period", async () => {
  const { send, current, wallet, readPlan, calls, id, time, billing, provider, apiPlan } = await fixture();
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 75);
  const starts = +time.now() + 300000;
  const renewal = {
    product_id: "monthly",
    transaction_id: "new",
    store: "APP_STORE",
    price: 5,
    purchased_at_ms: starts,
    expiration_at_ms: starts + 300000,
  };
  Object.assign(current, {
    purchase_date: new Date(starts).toISOString(),
    expires_date: new Date(starts + 300000).toISOString(),
    store_transaction_id: "new",
    price: null,
  });
  expect((await send("RENEWAL", renewal)).status).toBe(200);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(starts));
  expect((await wallet.balance(id)).available).toBe(25);
  expect(calls()).toBe(2);
  time.advance(300000);
  expect((await apiPlan()).plan).toBe("pro");
  expect((await billing.claims({ id })).plan).toBe("pro");
  expect(calls()).toBe(2);
  expect((await wallet.balance(id)).available).toBe(100);
  await wallet.consume(id, time.operationId(), 10);
  expect((await readPlan()).plan).toBe("pro");
  expect(calls()).toBe(2);
  const older = { ...renewal, transaction_id: "one", purchased_at_ms: starts - 300000 };
  expect((await send("RENEWAL", older)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(90);
});

test("an expired session and its claims fall back to free even during a provider outage", async () => {
  const { provider, id, time, fail, readPlan, billing, wallet, calls, jwtPlan } = await fixture();
  await provider.refresh(id);
  time.advance(300000);
  fail();
  expect(await readPlan()).toMatchObject({ plan: "free", planExpiresAt: null });
  expect(await billing.claims({ id })).toEqual({
    plan: "free",
    planExpiresAt: null,
    subscriptionSource: null,
  });
  expect(await jwtPlan()).toBe("free");
  expect(calls()).toBe(1);
  expect((await wallet.balance(id)).available).toBe(0);
});

test("RevenueCat without a wallet still refreshes access and rejects a missing paid entitlement", async () => {
  const config = {
    subscriptions: { plus: { credits: 0, revenuecat: { ios: "monthly", android: "monthly" } } },
  };
  let active = false;
  const billing = createBilling({
    catalog: config,
    providers: {
      revenuecat: {
        entitlement: "paid",
        environment: "SANDBOX",
        webhookToken: token,
        apiKey: "test",
        fetch: async () =>
          Response.json({
            subscriber: {
              entitlements: active ? { paid: { product_identifier: "monthly" } } : {},
              subscriptions: {
                monthly: {
                  store: "app_store",
                  store_transaction_id: "one",
                  is_sandbox: true,
                  expires_date: new Date(Date.now() + 300000).toISOString(),
                  period_type: "normal",
                },
              },
            },
          }),
      },
    },
  });
  const { request, user, adapter } = await setup([billing]);
  const { id } = await user();
  const purchase = () =>
    request(
      "/revenuecat/webhook",
      {
        event: {
          type: "INITIAL_PURCHASE",
          app_user_id: id,
          environment: "SANDBOX",
          store: "APP_STORE",
          transaction_id: "one",
          product_id: "monthly",
          price: 10,
        },
      },
      { authorization: "Bearer " + token },
    );
  expect((await purchase()).status).toBe(503);
  active = true;
  expect((await purchase()).status).toBe(200);
  expect(
    await adapter.findOne({ model: "billingPeriods", where: [{ field: "userId", value: id }] }),
  ).toMatchObject({
    plan: "plus",
  });
});

test("unknown products cannot supply payment evidence for a price-less transaction", async () => {
  const { send, current, wallet, id } = await fixture();
  current.price = null;
  await send("RENEWAL", { product_id: "other", store: "APP_STORE", transaction_id: "one", price: 5 });
  expect((await wallet.balance(id)).periodCredits).toBe(0);
});

for (const first of ["balance", "reserve", "consume", "JWT"]) {
  test("early renewal is already active for " + first + " without an explicit refresh", async () => {
    const { send, current, wallet, balance, jwtPlan, id, time, provider, calls } = await fixture();
    await provider.refresh(id);
    const starts = +time.now() + 300000;
    Object.assign(current, {
      purchase_date: new Date(starts).toISOString(),
      expires_date: new Date(starts + 300000).toISOString(),
      store_transaction_id: "new",
      price: null,
    });
    const result = await send("RENEWAL", {
      product_id: "monthly",
      transaction_id: "new",
      store: "APP_STORE",
      price: 5,
      purchased_at_ms: starts,
      expiration_at_ms: starts + 300000,
    });
    expect(result.status).toBe(200);
    time.advance(300001);
    if (first === "JWT") expect(await jwtPlan()).toBe("pro");
    if (first === "balance") expect(await balance()).toMatchObject({ available: 100 });
    if (first === "reserve") expect((await wallet.reserve(id, time.operationId(), 1)).available).toBe(99);
    if (first === "consume") expect((await wallet.consume(id, time.operationId(), 1)).available).toBe(99);
    expect(await jwtPlan()).toBe("pro");
    expect(calls()).toBe(2);
  });
}

test("free packs are ignored and unknown prices require confirmation", async () => {
  const { send, wallet, id } = await fixture();
  const pack = { product_id: "pack", transaction_id: "p1", store: "APP_STORE" };
  expect((await send("NON_RENEWING_PURCHASE", { ...pack, price: 0 })).status).toBe(200);
  expect((await send("NON_RENEWING_PURCHASE", { ...pack, price: null })).status).toBe(503);
  expect((await wallet.balance(id)).available).toBe(0);
  expect((await send("NON_RENEWING_PURCHASE", { ...pack, price: 4 })).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(30);
});

test("packs alone require no entitlement, count quantities once and keep credits beyond the stats window", async () => {
  const time = clock();
  const plugin = createBilling({
    catalog: { packs: { small: { credits: 50, revenuecat: { ios: "coins", android: "coins" } } } },
    providers: {
      revenuecat: {
        apiKey: "local_test",
        webhookToken: token,
        environment: "SANDBOX",
        fetch: async () => {
          throw new Error("Unnecessary subscriber request");
        },
      },
    },
    credits: { serviceToken: token, now: time.now },
  });
  const { request, user } = await setup([plugin]);
  const { id } = await user();
  const other = await user("other@example.org");
  expect(plugin.schema).toHaveProperty("billingAccounts");
  expect(plugin.schema).not.toHaveProperty("user");
  const event = {
    type: "NON_RENEWING_PURCHASE",
    app_user_id: id,
    environment: "SANDBOX",
    transaction_id: "42",
    store: "APP_STORE",
    product_id: "coins",
    price: 10,
    quantity: 2,
    purchased_at_ms: +time.now(),
  };
  const headers = { authorization: "Bearer " + token };
  const notify = (changes = {}) =>
    request("/revenuecat/webhook", { event: { ...event, ...changes } }, headers);
  const stats = (userId = id) => plugin.credits.packStats(userId, { days: 30 });
  expect((await notify()).status).toBe(200);
  expect((await notify()).status).toBe(200);
  expect(await stats()).toEqual({ packs: 2, credits: 100 });
  expect(await stats(other.id)).toEqual({ packs: 0, credits: 0 });
  expect((await notify({ store: "PLAY_STORE", quantity: 1 })).status).toBe(200);
  expect(
    (
      await notify({
        type: "CANCELLATION",
        cancel_reason: "CUSTOMER_SUPPORT",
        event_timestamp_ms: +time.now(),
      })
    ).status,
  ).toBe(200);
  expect(await stats()).toEqual({ packs: 3, credits: 150 });
  expect((await request("/credits/pack-stats", { userId: id, days: 30 })).status).toBe(401);
  expect(await (await request("/credits/pack-stats", { userId: id, days: 30 }, headers)).json()).toEqual({
    packs: 3,
    credits: 150,
  });
  time.advance(30 * 86400000);
  expect(await stats()).toEqual({ packs: 0, credits: 0 });
  expect((await plugin.credits.balance(id)).available).toBe(50);
});

test("the first paid period replaces the opening allowance, even with an outstanding hold", async () => {
  const { wallet, id, time, send, balance } = await fixture(15);
  expect((await balance()).available).toBe(15);
  const hold = time.operationId();
  await wallet.reserve(id, hold, 8);
  expect((await balance()).available).toBe(7);
  expect((await send("INITIAL_PURCHASE")).status).toBe(200);
  await wallet.settle(id, hold, 3);
  expect(await balance()).toMatchObject({ available: 100, permanentCredits: 0 });
});

test("TestFlight unlocks the account without funding a wallet or replacing a live purchase", async () => {
  const { current, send, plan, balance, jwtPlan, provider, id, wallet, time, adapter } = await fixture(
    10,
    "PRODUCTION",
  );
  const usage = () => adapter.findOne({ model: "billingAccounts", where: [{ field: "userId", value: id }] });
  await wallet.consume(id, time.operationId(), 3);
  const event = { store: "APP_STORE", product_id: "monthly", transaction_id: "one", price: 4.99 };
  expect((await send("INITIAL_PURCHASE", event)).status).toBe(200);
  expect(await jwtPlan()).toBe("pro");
  await send("NON_RENEWING_PURCHASE", { ...event, product_id: "pack" });
  expect(await balance()).toMatchObject({ available: 7 });
  expect(await usage()).toMatchObject({ creditsConsumed: 3, requestCount: 1 });
  current.refunded_at = new Date().toISOString();
  await send("CANCELLATION", event);
  expect(await plan()).toBe("free");
  current.refunded_at = null;
  current.is_sandbox = false;
  await provider.refresh(id);
  current.is_sandbox = true;
  current.refunded_at = new Date().toISOString();
  await provider.refresh(id);
  await send("EXPIRATION", event);
  expect(await plan()).toBe("pro");
  expect(await balance()).toMatchObject({ available: 100 });
  expect(await usage()).toMatchObject({ creditsConsumed: 0, requestCount: 0 });
});

test("refunding an early renewal removes its credits and caps access at the old expiry", async () => {
  const { current, wallet, send, provider, id, time, readPlan } = await fixture();
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 75);
  const starts = +time.now() + 300000;
  const renewal = {
    product_id: "monthly",
    transaction_id: "next",
    store: "APP_STORE",
    price: 5,
    purchased_at_ms: starts,
    expiration_at_ms: starts + 300000,
  };
  expect((await send("RENEWAL", renewal)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(25);
  Object.assign(current, {
    store_transaction_id: "next",
    purchase_date: new Date(starts).toISOString(),
    expires_date: new Date(starts + 300000).toISOString(),
    refunded_at: time.now().toISOString(),
  });
  expect((await send("CANCELLATION", { ...renewal, cancel_reason: "CUSTOMER_SUPPORT" })).status).toBe(200);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(starts));
  expect((await wallet.balance(id)).available).toBe(25);
  time.advance(300000);
  expect((await readPlan()).plan).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
  // Even a stale paid snapshot cannot fund a fully refunded receipt.
  current.refunded_at = null;
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(0);
});

test("RevenueCat records authenticated retries, ignored and failed deliveries for 90 days", async () => {
  const { send, time, adapter, id, fail } = await fixture();
  const model = "billingWebhookEvents";
  const event = { id: "evt_1", subscriber_attributes: { email: "private@example.org" } };
  expect((await send("RENEWAL", event, "wrong")).status).toBe(401);
  expect(await adapter.count({ model })).toBe(0);
  await send("TEST", event);
  const starts = +time.now() + 300000;
  time.advance(1);
  await send("RENEWAL", event);
  await send("RENEWAL", event);
  await send("RENEWAL", {
    ...event,
    transaction_id: "next",
    store: "APP_STORE",
    product_id: "monthly",
    price: 5,
    purchased_at_ms: starts,
    expiration_at_ms: starts + 300000,
  });
  fail();
  expect((await send("RENEWAL", event)).status).toBe(503);
  const rows = await adapter.findMany<{
    status: string;
    error: string | null;
    payload: { transaction_id?: string };
  }>({ model });
  expect(rows.map((row) => row.status).sort()).toEqual([
    "failed",
    "ignored",
    "ignored",
    "processed",
    "processed",
  ]);
  expect(rows.find((row) => row.status === "failed")?.error).toBe("SYNC_FAILED");
  expect(rows.find((row) => row.payload.transaction_id === "next")).toMatchObject({
    status: "processed",
    provider: "revenuecat",
    userId: id,
    eventId: event.id,
    environment: "SANDBOX",
    payload: { transaction_id: "next" },
  });
  expect(JSON.stringify(rows)).not.toContain("private@example.org");
  expect(JSON.stringify(rows)).not.toContain(token);
  time.advance(90 * 86400000);
  await send("TEST", { id: "cleanup" });
  expect(await adapter.count({ model, where: [{ field: "eventId", value: event.id }] })).toBe(4);
});

test("TestFlight in production renews access at the period boundary without paid credits or a second webhook", async () => {
  const { current, send, apiPlan, id, wallet, time, calls } = await fixture(0, "PRODUCTION");
  await send("INITIAL_PURCHASE", { store: "APP_STORE", transaction_id: "one", price: 5 });
  const starts = current.expires_date;
  time.advance(266000);
  current.purchase_date = starts;
  current.store_transaction_id = "next";
  current.expires_date = new Date(Date.parse(starts) + 300000).toISOString();
  await send("RENEWAL", { store: "APP_STORE", transaction_id: "next", price: 5 });
  expect((await apiPlan()).planExpiresAt).toEqual(new Date(starts));
  time.advance(34000);
  expect(await apiPlan()).toMatchObject({ plan: "pro", planExpiresAt: new Date(current.expires_date) });
  expect((await wallet.balance(id)).periodCredits).toBe(0);
  expect(calls()).toBe(2);
});

test("a failed audit write cannot undo a payment or cause redelivery", async () => {
  const { send, adapter, wallet, id } = await fixture();
  const create = adapter.create;
  let attempted = false;
  adapter.create = (input) => {
    if (input.model === "billingWebhookEvents") {
      attempted = true;
      throw new Error("audit unavailable");
    }
    return create(input);
  };
  try {
    expect((await send("INITIAL_PURCHASE")).status).toBe(200);
    expect(attempted).toBe(true);
    expect((await wallet.balance(id)).available).toBe(100);
  } finally {
    adapter.create = create;
  }
});

test("an early paid renewal takes effect locally even while the subscriber API still reports the previous cycle", async () => {
  const { id, send, current, provider, time, wallet, readPlan, adapter } = await fixture();
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 100);
  await wallet.purchase(id, "pack", 10);
  const starts = Date.parse(current.expires_date);
  const event = {
    product_id: "monthly",
    transaction_id: "next",
    store: "APP_STORE",
    price: 5,
    purchased_at_ms: starts,
    expiration_at_ms: starts + 300000,
  };
  expect((await send("RENEWAL", event)).status).toBe(200);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 10 });
  expect((await send("RENEWAL", event)).status).toBe(200);
  await provider.refresh(id);
  time.advance(300001);
  await wallet.consume(id, time.operationId(), 10);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(event.expiration_at_ms));
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 90, permanentCredits: 10 });
  expect(await adapter.count({ model: "billingPayments" })).toBe(3);
});

test("a paid Play upgrade on the same expiry grants the full new quota even with an empty wallet", async () => {
  const { id, current, send, wallet, adapter, time, provider } = await fixture();
  Object.assign(current, { store: "play_store", product_plan_identifier: "basic" });
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 40);
  time.advance(50000);
  await send("PRODUCT_CHANGE", { new_product_id: "monthly" });
  expect((await wallet.balance(id)).available).toBe(0);
  Object.assign(current, {
    product_plan_identifier: null,
    store_transaction_id: "upgrade",
    purchase_date: time.now().toISOString(),
    price: null,
  });
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(0);
  const upgrade = { store: "PLAY_STORE", product_id: "monthly", transaction_id: "upgrade", price: 3 };
  expect((await send("INITIAL_PURCHASE", upgrade)).status).toBe(200);
  await wallet.consume(id, time.operationId(), 10);
  await send("INITIAL_PURCHASE", upgrade);
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(90);
  const where = [{ field: "userId", value: id }];
  const model = "billingPayments";
  expect(await adapter.count({ model })).toBe(2);
  expect(
    await adapter.findOne({
      model,
      where: [...where, { field: "reference", value: "rc:SANDBOX:play_store:upgrade" }],
    }),
  ).toMatchObject({ amount: 100, periodId: "rc:SANDBOX:play_store:upgrade" });
  expect(
    await adapter.findOne({
      model: "billingPeriods",
      where: [...where, { field: "periodId", value: "rc:SANDBOX:play_store:upgrade" }],
    }),
  ).toMatchObject({
    creditsConsumed: 10,
    requestCount: 1,
  });
});

/* Regression cases from the renewal audit */
for (const refundFirst of [true, false]) {
  test(
    "a refunded future renewal cannot replace today's balance, refund first = " + refundFirst,
    async () => {
      const { provider, time, current, send, wallet, readPlan, id } = await fixture();
      await provider.refresh(id);
      await wallet.consume(id, time.operationId(), 75);
      const start = Date.parse(current.expires_date);
      const sale = {
        product_id: "monthly",
        transaction_id: "next",
        store: "APP_STORE",
        price: 5,
        purchased_at_ms: start,
        expiration_at_ms: start + 300000,
      };
      if (!refundFirst) expect((await send("RENEWAL", sale)).status).toBe(200);
      expect(
        (await send("CANCELLATION", { ...sale, price: -5, cancel_reason: "CUSTOMER_SUPPORT" })).status,
      ).toBe(200);
      expect((await send("RENEWAL", sale)).status).toBe(200);
      expect((await readPlan()).planExpiresAt).toEqual(new Date(start));
      expect((await wallet.balance(id)).available).toBe(25);
      time.advance(300000);
      expect((await readPlan()).plan).toBe("free");
      expect((await wallet.balance(id)).available).toBe(0);
    },
  );
}

test("a renewal with a stale entitlement retries without consuming its future grant", async () => {
  const { current, subscriber, send, time, wallet, provider, id, readPlan } = await fixture();
  await provider.refresh(id);
  await wallet.consume(id, time.operationId(), 100);
  const start = Date.parse(current.expires_date);
  const event = {
    product_id: "monthly",
    transaction_id: "next",
    store: "APP_STORE",
    price: 5,
    purchased_at_ms: start,
    expiration_at_ms: start + 300000,
  };
  Object.assign(subscriber.entitlements.paid, { expires_date: current.expires_date });
  current.purchase_date = current.expires_date;
  current.store_transaction_id = "next";
  current.expires_date = new Date(event.expiration_at_ms).toISOString();
  expect((await send("RENEWAL", event)).status).toBe(503);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(start));
  time.advance(300001);
  Object.assign(subscriber.entitlements.paid, { expires_date: current.expires_date });
  expect((await send("RENEWAL", event)).status).toBe(200);
  await wallet.consume(id, time.operationId(), 10);
  await provider.refresh(id);
  expect((await wallet.balance(id)).available).toBe(90);
});

/* Period boundaries, retries and payment ordering */
type Fixture = Awaited<ReturnType<typeof fixture>>;
const available = async (f: Fixture) => (await f.wallet.balance(f.id)).available;
const reads = async (f: Fixture) => [(await f.readPlan()).plan, await available(f)];
function sale(f: Fixture, n = 1) {
  const start = Date.parse(f.current.expires_date) + (n - 1) * 300000;
  return {
    product_id: "monthly",
    transaction_id: "next" + n,
    store: "APP_STORE",
    price: 5,
    purchased_at_ms: start,
    expiration_at_ms: start + 300000,
  };
}
function display(f: Fixture, e: ReturnType<typeof sale>) {
  Object.assign(f.current, {
    store_transaction_id: e.transaction_id,
    purchase_date: new Date(e.purchased_at_ms).toISOString(),
    expires_date: new Date(e.expiration_at_ms).toISOString(),
  });
}
async function start(f: Fixture) {
  await f.provider.refresh(f.id);
  await f.wallet.consume(f.id, f.time.operationId(), 75);
}
test("a transfer after early renewal cannot reactivate the previous account", async () => {
  const f = await fixture();
  await start(f);
  const next = sale(f);
  expect((await f.send("RENEWAL", next)).status).toBe(200);
  const other = await f.transferTo("other@example.org");
  expect(
    (
      await f.send("TRANSFER", {
        environment: undefined,
        app_user_id: undefined,
        transferred_from: ["demo:" + f.id],
        transferred_to: ["demo:" + other],
      })
    ).status,
  ).toBe(200);
  const before = await reads(f);
  f.time.advance(300000);
  display(f, next);
  await f.provider.refresh(other);

  expect([before, await reads(f), await f.plan(other)]).toEqual([["free", 0], ["free", 0], "pro"]);
});
for (const update of [false, true])
  test("renewals arrive out of order, provider displays latest = " + update, async () => {
    const f = await fixture();
    await start(f);
    const a = [sale(f), sale(f, 2), sale(f, 3)];
    if (update) display(f, a[2]!);
    const statuses = [];
    for (const i of [2, 0, 1]) statuses.push((await f.send("RENEWAL", a[i])).status);
    const v = [await reads(f)];
    for (let i = 0; i < 3; i++) {
      f.time.advance(300000);
      v.push(await reads(f));
    }

    expect([statuses, v]).toEqual([
      [200, 200, 200],
      [
        ["pro", 25],
        ["pro", 100],
        ["pro", 100],
        ["pro", 100],
      ],
    ]);
  });
test("trial to future paid renewal preserves welcome until the boundary", async () => {
  const f = await fixture(15);
  f.current.period_type = "trial";
  f.current.price = { amount: 0 };
  await f.provider.refresh(f.id);
  const before = await available(f);
  const next = sale(f);
  expect((await f.send("RENEWAL", next)).status).toBe(200);
  const until = await available(f);
  f.time.advance(300000);

  expect([before, until, await available(f)]).toEqual([15, 15, 100]);
});
test("a normal cancellation does not cut a paid term", async () => {
  const f = await fixture();
  await start(f);
  const e = {
    product_id: "monthly",
    transaction_id: "one",
    store: "APP_STORE",
    price: 5,
    cancel_reason: "UNSUBSCRIBE",
  };
  expect((await f.send("CANCELLATION", e)).status).toBe(200);
  const before = await reads(f);
  f.time.advance(300000);

  expect([before, await reads(f)]).toEqual([
    ["pro", 25],
    ["free", 0],
  ]);
});
test("a future refund then a replay keeps the previous allowance", async () => {
  const f = await fixture();
  await start(f);
  const n = sale(f);
  expect((await f.send("RENEWAL", n)).status).toBe(200);
  f.time.advance(1000);
  await f.send("CANCELLATION", { ...n, cancel_reason: "CUSTOMER_SUPPORT", price: -5 });
  await f.send("RENEWAL", n);
  const before = await reads(f);
  f.time.advance(300000);

  expect([before, await reads(f)]).toEqual([
    ["pro", 25],
    ["free", 0],
  ]);
});
test("normal paid rollover, hold, pack and restore", async () => {
  const f = await fixture();
  await start(f);
  f.time.advance(290000);
  await f.wallet.purchase(f.id, "pack", 30);
  const h = f.time.operationId();
  await f.wallet.reserve(f.id, h, 35);
  const n = sale(f);
  await f.send("RENEWAL", n);
  const before = await available(f);
  f.time.advance(10000);
  await f.wallet.settle(f.id, h, 20);
  const after = await available(f);
  await f.wallet.consume(f.id, f.time.operationId(), 10);
  display(f, n);
  await f.provider.refresh(f.id);
  await f.provider.refresh(f.id);

  expect([before, after, await available(f)]).toEqual([20, 130, 120]);
});
test("a duplicate old renewal cannot restore an exhausted newer period", async () => {
  const f = await fixture();
  await start(f);
  const n = sale(f);
  const old = {
    ...n,
    transaction_id: "one",
    purchased_at_ms: n.purchased_at_ms - 300000,
    expiration_at_ms: n.purchased_at_ms,
  };
  display(f, n);
  f.time.advance(300000);
  await f.send("RENEWAL", n);
  await f.wallet.consume(f.id, f.time.operationId(), 100);
  await f.send("RENEWAL", old);
  await f.provider.refresh(f.id);

  expect(await reads(f)).toEqual(["pro", 0]);
});
test("TestFlight on production is access-only at renewal", async () => {
  const f = await fixture(15, "PRODUCTION");
  await f.send("INITIAL_PURCHASE");
  await f.wallet.consume(f.id, f.time.operationId(), 15);
  const n = sale(f);
  display(f, n);
  f.time.advance(300000);
  await f.send("RENEWAL", n);
  await f.provider.refresh(f.id);

  expect(await reads(f)).toEqual(["pro", 0]);
});
test("old expiry, early receipt, later event w/o active entitlement", async () => {
  const f = await fixture();
  await start(f);
  const n = sale(f);
  await f.send("RENEWAL", n);
  f.time.advance(300000);
  Object.assign(f.subscriber, { entitlements: {} });
  const before = await reads(f);
  const status = (
    await f.send("EXPIRATION", {
      transaction_id: "one",
      expiration_at_ms: n.purchased_at_ms,
      store: "APP_STORE",
      product_id: "monthly",
    })
  ).status;

  expect([before, status, await reads(f)]).toEqual([["pro", 100], 200, ["pro", 100]]);
});
test("monthly credit pack refund before payment and refund reversal", async () => {
  const f = await fixture();
  await start(f);
  const e = { product_id: "pack", transaction_id: "pack-one", store: "APP_STORE", price: 5 };
  await f.send("CANCELLATION", { ...e, cancel_reason: "CUSTOMER_SUPPORT", price: -5 });
  await f.send("NON_RENEWING_PURCHASE", e);
  const before = await available(f);
  f.time.advance(1000);
  await f.send("REFUND_REVERSED", e);
  await f.send("NON_RENEWING_PURCHASE", e);

  expect([before, await available(f)]).toEqual([25, 55]);
});
test("effective paid change with earlier end and old receipt replay", async () => {
  const f = await fixture();
  f.current.store = "play_store";
  Object.assign(f.current, { product_plan_identifier: "basic" });
  await f.provider.refresh(f.id);
  await f.wallet.consume(f.id, f.time.operationId(), 40);
  f.time.advance(10000);
  const n = sale(f);
  const update = {
    ...n,
    store: "PLAY_STORE",
    purchased_at_ms: +f.time.now(),
    expiration_at_ms: +f.time.now() + 200000,
  };
  display(f, update);
  Object.assign(f.current, { product_plan_identifier: null });
  const status = (await f.send("INITIAL_PURCHASE", update)).status;
  const before = await available(f);
  await f.wallet.consume(f.id, f.time.operationId(), 5);
  await f.provider.refresh(f.id);
  await f.send("INITIAL_PURCHASE", update);

  expect([status, before, await reads(f)]).toEqual([200, 100, ["pro", 95]]);
});
test("stale entitlement requires redelivery before it confirms the new dates", async () => {
  const f = await fixture();
  await start(f);
  const n = sale(f);
  Object.assign(f.subscriber.entitlements.paid, { expires_date: f.current.expires_date });
  display(f, n);
  const first = (await f.send("RENEWAL", n)).status;
  const before = await reads(f);
  f.time.advance(300001);
  Object.assign(f.subscriber.entitlements.paid, { expires_date: f.current.expires_date });
  const second = (await f.send("RENEWAL", n)).status;
  await f.provider.refresh(f.id);

  expect([first, before, second, await reads(f)]).toEqual([503, ["pro", 25], 200, ["pro", 100]]);
});

test("welcome credits cannot reappear after an early paid first term expires without activity", async () => {
  const f = await fixture(15);
  f.current.period_type = "trial";
  f.current.price = { amount: 0 };
  await f.provider.refresh(f.id);
  const next = sale(f);
  await f.send("RENEWAL", next);
  f.time.advance(299999);
  expect(await available(f)).toBe(15);
  f.time.advance(300001);
  expect(await reads(f)).toEqual(["free", 0]);
  await expect(f.wallet.consume(f.id, f.time.operationId(), 1)).rejects.toThrow("INSUFFICIENT_CREDITS");
});

test("only the expiring transaction ends, even when its successor starts later", async () => {
  const f = await fixture();
  await start(f);
  const later = sale(f, 2);
  await f.send("RENEWAL", later);
  f.time.advance(300000);
  Object.assign(f.subscriber, { entitlements: {} });
  await f.send("EXPIRATION", { store: "APP_STORE", transaction_id: "one", expiration_at_ms: +f.time.now() });
  expect(await reads(f)).toEqual(["free", 0]);
  f.time.advance(300000);
  expect(await reads(f)).toEqual(["pro", 100]);
});

test("a late release cannot resurrect welcome credits replaced by a short first term", async () => {
  const f = await fixture(15);
  const hold = f.time.operationId();
  await f.wallet.reserve(f.id, hold, 15);
  f.current.expires_date = new Date(+f.time.now() + 10000).toISOString();
  await f.provider.refresh(f.id);
  f.time.advance(10000);
  expect((await f.wallet.release(f.id, hold)).available).toBe(0);
  expect(await reads(f)).toEqual(["free", 0]);
});
test("an invalid authenticated purchase leaves a redacted failure, an invalid token leaves nothing", async () => {
  const f = await fixture();
  const invalid = { quantity: 0, subscriber_attributes: { private: "never-store" } };
  expect((await f.send("NON_RENEWING_PURCHASE", invalid, "bad")).status).toBe(401);
  expect((await f.send("NON_RENEWING_PURCHASE", invalid)).status).toBe(400);
  const rows = await f.adapter.findMany({ model: "billingWebhookEvents" });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: "failed", error: "BAD_REQUEST" });
  expect(JSON.stringify(rows)).not.toContain("never-store");
});
