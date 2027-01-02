import { expect, spyOn, test } from "bun:test";
import { jwt } from "better-auth/plugins";
import Stripe from "stripe";
import { billing as createBilling } from "../src/index.js";
import { clock, database, postgres, setup, token } from "../../../tests/helpers.js";

async function fixture(allowPromotionCodes?: boolean) {
  const db = await database();
  const time = clock();
  const config = {
    subscriptions: {
      premium: {
        credits: 80,
        stripe: { product: "prod_premium", price: "price" },
        revenuecat: { ios: "ios", android: "android:monthly" },
      },
    },
    packs: {
      coins: {
        credits: 10,
        stripe: { product: "prod_pack", price: "pack" },
        revenuecat: { ios: "coins", android: "coins" },
      },
    },
  };
  const client = new Stripe("sk_test_mock", {
    host: "127.0.0.1",
    port: 1,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  const customer = "cus_test";
  const sessions: { id: string; status: string; url: string; cancel: string; key: string }[] = [];
  const reads = { stripe: 0, mobile: 0 };
  const state = { stripe: false, mobile: null as "ios" | "android" | null, outage: false, duplicate: false };
  const start = Math.floor(+time.now() / 1000);
  const sub = {
    id: "sub_a",
    customer,
    livemode: false,
    status: "active",
    items: {
      data: [
        {
          id: "si_1",
          price: {
            id: "price",
            product: "prod_premium",
            recurring: { interval: "month", interval_count: 1 },
          },
          current_period_start: start,
          current_period_end: start + 3600,
        },
      ],
    },
  };
  Object.assign(client.subscriptions, {
    list: async () => {
      reads.stripe++;
      return { data: state.stripe ? [sub] : [], has_more: false };
    },
  });
  Object.assign(client.checkout.sessions, {
    create: async (input: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
      const id = "cs_" + sessions.length;
      const session = {
        id,
        status: "open",
        url: "https://example.test/" + id,
        cancel: input.cancel_url!,
        key: options?.idempotencyKey!,
      };
      sessions.push(session);
      return { ...session, livemode: false };
    },
    retrieve: async (id: string) => ({
      ...sessions.find((s) => s.id === id)!,
      livemode: false,
      mode: "subscription",
      line_items: { data: [{ price: { id: "price" } }] },
    }),
    expire: async (id: string) => {
      const session = sessions.find((s) => s.id === id)!;
      if (session.status !== "open") throw new Error("not open");
      session.status = "expired";
      return session;
    },
  });
  const secret = "whsec_test";
  const web = {
    client,
    returnUrl: "https://example.org/billing",
    livemode: false,
    allowPromotionCodes,
    webhookSecret: secret,
  };
  const period = {
    store: "app_store",
    store_transaction_id: "one",
    is_sandbox: true,
    period_type: "normal",
    expires_date: new Date(+time.now() + 7_200_000).toISOString(),
    price: { amount: 10 },
  };
  const billing = createBilling({
    catalog: config,
    credits: { now: time.now },
    providers: {
      stripe: web,
      revenuecat: {
        entitlement: "paid",
        environment: "SANDBOX",
        apiKey: "test",
        webhookToken: token,
        fetch: async () => {
          reads.mobile++;
          if (state.outage) return new Response(null, { status: 503 });
          const product = state.mobile;
          return Response.json({
            subscriber: {
              entitlements: product ? { paid: { product_identifier: product } } : {},
              subscriptions: {
                ...(product === "ios" || state.duplicate ? { ios: period } : {}),
                ...(product === "android" || state.duplicate
                  ? { android: { ...period, store: "play_store", product_plan_identifier: "monthly" } }
                  : {}),
              },
            },
          });
        },
      },
    },
  });
  const wallet = billing.credits;
  const tokens = jwt({ jwt: { definePayload: ({ user }) => billing.claims(user) } });
  const { request, adapter, auth } = await setup([billing, tokens], db);
  const signup = await request("/sign-up/email", {
    email: "test@example.org",
    name: "Test",
    password: "testing-123",
  });
  const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  const {
    user: { id },
  } = (await auth.api.getSession({ headers: new Headers(headers) }))!;
  const readPlan = () => billing.subscriptions.get(id);
  const where = [{ field: "userId", value: id }];
  await adapter.create({ model: "billingAccounts", data: { userId: id, stripeCustomerId: customer } });
  const row = async () =>
    ({
      ...(await adapter.findOne<Record<string, unknown>>({ model: "billingAccounts", where })),
      plan: (await readPlan()).plan,
    }) as Record<string, unknown>;
  const startWeb = () => request("/stripe/checkout", { subscription: "premium" }, headers);
  const begin = (platform = "ios") => request("/billing/begin-checkout", { platform }, headers);
  const post = (path: string, data = {}) => request("/billing/" + path, data, headers);
  const sendRC = (type = "INITIAL_PURCHASE", fields = {}) =>
    request(
      "/revenuecat/webhook",
      { event: { type, environment: "SANDBOX", app_user_id: id, ...fields } },
      { authorization: "Bearer " + token },
    );
  async function sendStripe(type: string, object: unknown = sub) {
    const body = {
      id: "evt_local",
      created: Math.floor(+time.now() / 1000),
      type,
      livemode: false,
      data: { object },
    };
    const signature = await client.webhooks.generateTestHeaderStringAsync({
      payload: JSON.stringify(body),
      secret,
    });
    return request("/stripe/webhook", body, { "stripe-signature": signature });
  }
  const invoice = () =>
    sendStripe("invoice.paid", {
      id: "in_paid",
      customer,
      status: "paid",
      amount_paid: 999,
      parent: { subscription_details: { subscription: sub.id } },
      lines: {
        data: [
          {
            parent: {
              subscription_item_details: {
                subscription: sub.id,
                subscription_item: "si_1",
                proration: false,
              },
            },
            period: { start, end: start + 3600 },
            amount: 999,
            pricing: { price_details: { price: "price", product: "prod_premium" } },
          },
        ],
      },
    });
  const claims = async () => {
    const body = await auth.api.getToken({ headers: new Headers(headers) });
    return (await auth.api.verifyJWT({ body })).payload;
  };
  return {
    db,
    reads,
    period,
    logger: (await auth.$context).logger,
    id,
    wallet,
    time,
    request,
    headers,
    begin,
    startWeb,
    post,
    sessions,
    readPlan,
    claims,
    state,
    row,
    sendRC,
    sendStripe,
    sub,
    invoice,
    client,
  };
}

test("promotion codes are opt-in and only apply to account subscriptions", async () => {
  for (const enabled of [undefined, true]) {
    const f = await fixture(enabled);
    const create = spyOn(f.client.checkout.sessions, "create");
    expect((await f.startWeb()).status).toBe(200);
    const params = create.mock.calls[0]![0]!;
    expect(params.allow_promotion_codes).toBe(enabled);
    expect(params.payment_method_collection).toBe(enabled ? "if_required" : undefined);
    expect((await f.request("/stripe/checkout", { pack: "coins" }, f.headers)).status).toBe(200);
    const pack = create.mock.calls[1]![0]!;
    expect(pack.allow_promotion_codes).toBeUndefined();
    expect(pack.payment_method_collection).toBeUndefined();
  }
});

test("a fully discounted subscription grants and renews access without funding credits", async () => {
  const f = await fixture(true);
  f.state.stripe = true;
  const session = {
    mode: "subscription",
    customer: f.sub.customer,
    subscription: f.sub.id,
    amount_total: 0,
    payment_intent: null,
    payment_status: "no_payment_required",
  };
  expect((await f.sendStripe("checkout.session.completed", session)).status).toBe(200);
  expect((await f.readPlan()).plan).toBe("premium");
  expect((await f.sendStripe("invoice.paid", { status: "paid", amount_paid: 0 })).status).toBe(200);
  const item = f.sub.items.data[0]!;
  item.current_period_start = item.current_period_end;
  item.current_period_end += 3600;
  expect((await f.sendStripe("customer.subscription.updated")).status).toBe(200);
  expect((await f.readPlan()).planExpiresAt).toEqual(new Date(item.current_period_start * 1000));
  f.time.advance(3600000);
  expect((await f.readPlan()).planExpiresAt).toEqual(new Date(item.current_period_end * 1000));
  expect((await f.wallet.balance(f.id)).available).toBe(0);
});

test("one checkout wins across web and mobile, including two devices on the same store", async () => {
  for (const other of ["web", "ios", "android"]) {
    const f = await fixture();
    const results = await Promise.all([f.begin(), other === "web" ? f.startWeb() : f.begin(other)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(f.sessions.length).toBe(other === "web" && results[1].ok ? 1 : 0);
  }
});

async function concurrentUpdates(
  { db, id }: Awaited<ReturnType<typeof fixture>>,
  start: () => Promise<Response[]>,
) {
  if (!("connect" in db)) throw new Error("PostgreSQL required");
  const owner = await db.connect();
  try {
    await owner.query("BEGIN");
    await owner.query('SELECT 1 FROM "billingAccounts" WHERE "userId"=$1 FOR UPDATE', [id]);
    const writes = start();
    const deadline = Date.now() + 5000;
    let waiting = 0;
    do {
      const r = await db.query(`SELECT count(DISTINCT pid)::int AS waiting FROM pg_stat_activity
        WHERE application_name = current_schema() AND wait_event_type = 'Lock' AND query LIKE '%planRevision%'`);
      waiting = r.rows[0].waiting;
      if (waiting === 2) break;
      await Bun.sleep(10);
    } while (Date.now() < deadline);
    await owner.query("COMMIT");
    const statuses = (await writes).map((r) => r.status).sort();
    expect(waiting).toBe(2);
    return statuses;
  } finally {
    owner.release(true);
  }
}

test.skipIf(!postgres)(
  "PostgreSQL serializes simultaneous web and mobile reservations on one account",
  async () => {
    const f = await fixture();
    expect(await concurrentUpdates(f, () => Promise.all([f.begin(), f.startWeb()]))).toEqual([200, 409]);
  },
);

test.skipIf(!postgres)(
  "PostgreSQL serializes duplicate handoffs and credits the new period once",
  async () => {
    const f = await overlappingSubscriptions();
    f.state.stripe = false;
    const notify = () => f.sendStripe("customer.subscription.deleted");
    expect(await concurrentUpdates(f, () => Promise.all([notify(), notify()]))).toEqual([200, 503]);
    expect((await f.readPlan()).subscriptionSource).toBe("ios");
    expect((await f.wallet.consume(f.id, f.time.operationId(), 15)).available).toBe(65);
    expect((await notify()).status).toBe(200);
    expect((await f.wallet.balance(f.id)).available).toBe(65);
  },
);

test("mobile disconnect blocks web until exactly five minutes and retries do not extend it", async () => {
  const { begin, startWeb, time, post, sessions, readPlan, request } = await fixture();
  expect((await request("/billing/begin-checkout", { platform: "ios" })).status).toBe(401);
  expect((await begin("web")).status).toBe(400);
  const attempt = await (await begin()).json();
  expect(attempt).toMatchObject({ platform: "ios", expiresAt: new Date(+time.now() + 300000).toISOString() });
  expect(await readPlan()).not.toHaveProperty("checkoutId");
  time.advance(299999);
  const blocked = await startWeb();
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({
    code: "CHECKOUT_IN_PROGRESS",
    platform: "ios",
    expiresAt: attempt.expiresAt,
  });
  time.advance(1);
  expect((await startWeb()).status).toBe(200);
  expect(sessions).toHaveLength(1);
  await post("cancel-checkout", { id: attempt.id });
  expect((await begin()).status).toBe(409);
});

test("only the matching cancellation can release a mobile checkout, and no callback can extend it", async () => {
  const { begin, startWeb, time, post, row } = await fixture();
  const { id } = await (await begin()).json();
  expect((await post("cancel-checkout", { id })).status).toBe(200);
  const next = await (await begin("android")).json();
  await post("cancel-checkout", { id });
  expect((await post("mark-pending", { id: next.id })).status).toBe(404);
  expect((await row())?.checkoutId).toBe(next.id);
  time.advance(300000);
  expect((await startWeb()).status).toBe(200);
});

test("an abandoned checkout rechecks RevenueCat even before the initial purchase webhook", async () => {
  const { begin, startWeb, time, state, sessions, readPlan, claims, id, wallet, sendRC } = await fixture();
  await begin("android");
  state.mobile = "android";
  time.advance(300000);
  state.outage = true;
  expect((await startWeb()).status).toBe(503);
  state.outage = false;
  const blocked = await startWeb();
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ code: "ALREADY_SUBSCRIBED", platform: "android" });
  expect(sessions).toHaveLength(0);
  expect(await readPlan()).toMatchObject({ plan: "premium", subscriptionSource: "android" });
  expect(await claims()).toMatchObject({ plan: "premium", subscriptionSource: "android" });
  expect(await readPlan()).not.toHaveProperty("subscriptionId");
  await wallet.consume(id, time.operationId(), 30);
  await sendRC();
  expect((await wallet.balance(id)).available).toBe(50);
});

test("identical web retries resume, abandoned or cancelled links can no longer be paid", async () => {
  const { startWeb, sessions, begin, time, post } = await fixture();
  const original = await (await startWeb()).json();
  expect(await (await startWeb()).json()).toEqual(original);
  expect(sessions).toHaveLength(1);
  const id = new URL(sessions[0]!.cancel).searchParams.get("cancelCheckout");
  expect(sessions[0]!.key).toBe("betterlens-checkout:" + id);
  expect((await post("cancel-checkout", { id })).status).toBe(200);
  expect(sessions[0]!.status).toBe("expired");
  await startWeb();
  time.advance(300000);
  expect((await begin()).status).toBe(200);
  expect(sessions[1]!.status).toBe("expired");
});

test("a completed but unsettled Stripe payment still blocks a mobile checkout", async () => {
  const { startWeb, sessions, begin, time, sendStripe } = await fixture();
  await startWeb();
  sessions[0]!.status = "complete";
  time.advance(300000);
  const response = await begin();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "EXISTING_SUBSCRIPTION", platform: "web" });
  await sendStripe("checkout.session.async_payment_failed", { id: "cs_0", mode: "subscription" });
  expect((await begin()).status).toBe(200);
});

test("a paid Stripe invoice waits for confirmed iOS expiry and funds the handoff once", async () => {
  const {
    post,
    begin,
    state,
    row,
    wallet,
    id,
    sendStripe,
    invoice,
    readPlan,
    sendRC,
    headers,
    request,
    time,
  } = await fixture();
  await begin();
  state.mobile = "ios";
  expect((await post("refresh-subscription")).status).toBe(200);
  await wallet.consume(id, time.operationId(), 25);
  await sendStripe("customer.subscription.deleted");
  expect(await row()).toMatchObject({ plan: "premium", subscriptionSource: "ios", checkoutId: null });
  expect((await wallet.balance(id)).available).toBe(55);
  state.stripe = true;
  expect((await invoice()).status).toBe(200);
  expect((await invoice()).status).toBe(200);
  expect(await row()).toMatchObject({ subscriptionConflict: "web", subscriptionSource: "ios" });
  expect((await wallet.balance(id)).available).toBe(55);
  expect((await request("/stripe/checkout", { pack: "coins" }, headers)).status).toBe(200);
  state.mobile = null;
  expect((await sendRC("EXPIRATION")).status).toBe(200);
  expect(await readPlan()).toMatchObject({ subscriptionSource: "web", plan: "premium" });
  expect((await wallet.balance(id)).available).toBe(80);
  await wallet.consume(id, time.operationId(), 10);
  expect((await sendRC("EXPIRATION")).status).toBe(200);
  expect((await invoice()).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(70);
  expect(await row()).toMatchObject({ subscriptionConflict: null });
});

test("unrelated RevenueCat revocation and competing mobile payments do not overwrite Stripe", async () => {
  const { state, row, id, wallet, invoice, sendRC, readPlan, time } = await fixture();
  state.stripe = true;
  await invoice();
  await wallet.consume(id, time.operationId(), 20);
  await sendRC("EXPIRATION");
  expect((await wallet.balance(id)).available).toBe(60);
  state.mobile = "ios";
  await sendRC();
  await sendRC("RENEWAL");
  expect(await row()).toMatchObject({ subscriptionConflict: "ios", subscriptionSource: "web" });
  expect((await wallet.balance(id)).available).toBe(60);
  state.mobile = null;
  await sendRC("EXPIRATION");
  expect(await row()).toMatchObject({ subscriptionConflict: null });
  expect((await readPlan()).subscriptionSource).toBe("web");
});

test("warn only when a subscription conflict appears or either platform changes", async () => {
  const { state, id, logger, invoice, sendRC, sendStripe } = await fixture();
  const warn = spyOn(logger, "warn");
  state.stripe = true;
  expect((await invoice()).status).toBe(200);
  state.mobile = "ios";
  expect((await sendRC()).status).toBe(200);
  expect((await sendRC("RENEWAL")).status).toBe(200);
  state.mobile = "android";
  expect((await sendRC()).status).toBe(200);
  state.mobile = null;
  expect((await sendRC("EXPIRATION")).status).toBe(200);
  state.stripe = false;
  expect((await sendStripe("customer.subscription.deleted")).status).toBe(200);
  state.mobile = "ios";
  expect((await sendRC()).status).toBe(200);
  state.stripe = true;
  expect((await invoice()).status).toBe(200);
  state.mobile = "android";
  expect((await sendRC()).status).toBe(200);
  const event = { event: "subscription_conflict", userId: id };
  expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([
    { ...event, active: "web", conflicting: "ios" },
    { ...event, active: "web", conflicting: "android" },
    { ...event, active: "ios", conflicting: "web" },
    { ...event, active: "android", conflicting: "web" },
  ]);
});

test("a second mobile store cannot replace the first active subscription", async () => {
  const { state, sendRC, row, id, wallet, time } = await fixture();
  state.mobile = "ios";
  await sendRC();
  await wallet.consume(id, time.operationId(), 10);
  state.duplicate = true;
  const purchase = { store: "PLAY_STORE", product_id: "android:monthly", transaction_id: "one", price: 10 };
  expect((await sendRC("INITIAL_PURCHASE", purchase)).status).toBe(200);
  expect(await row()).toMatchObject({ subscriptionConflict: "android", subscriptionSource: "ios" });
  state.mobile = "android";
  expect((await sendRC("INITIAL_PURCHASE", purchase)).status).toBe(200);
  expect(await row()).toMatchObject({ subscriptionConflict: "android", subscriptionSource: "ios" });
  expect((await wallet.balance(id)).available).toBe(70);
});

test("an expired owner is verified before switching platforms", async () => {
  const { state, begin, post, invoice, time, readPlan } = await fixture();
  state.stripe = true;
  await invoice();
  time.advance(3600000);
  state.stripe = false;
  expect((await begin()).status).toBe(200);
  state.mobile = "ios";
  await post("refresh-subscription");
  expect(await readPlan()).toMatchObject({ plan: "premium", subscriptionSource: "ios" });
});

test("a checkout verifies the expiring owner before accepting another provider", async () => {
  const f = await fixture();
  f.state.mobile = "ios";
  expect((await f.sendRC()).status).toBe(200);
  f.time.advance(7_200_000);
  f.state.mobile = null;
  f.state.stripe = true;
  const start = Math.floor(+f.time.now() / 1000);
  const list = f.client.subscriptions.list;
  const {
    data: [sub],
  } = await list({});
  Object.assign(sub!.items.data[0]!, { current_period_start: start, current_period_end: start + 3600 });
  const result = await f.begin();
  expect(result.status).toBe(409);
  expect(await result.json()).toMatchObject({ code: "ALREADY_SUBSCRIBED", platform: "web" });
  expect(await f.row()).toMatchObject({ subscriptionSource: "web", subscriptionConflict: null });
});

test("a failed Stripe creation releases immediately and two browser tabs share at most one payable session", async () => {
  const { client, begin, post, sessions, startWeb } = await fixture();
  const create = client.checkout.sessions.create;
  Object.assign(client.checkout.sessions, {
    create: async () => {
      throw new Error("creation failed");
    },
  });
  expect((await startWeb()).status).toBe(503);
  const retry = await begin();
  expect(retry.status).toBe(200);
  await post("cancel-checkout", { id: (await retry.json()).id });
  Object.assign(client.checkout.sessions, { create });
  const requests = await Promise.all([startWeb(), startWeb()]);
  expect(requests.some((r) => r.ok)).toBe(true);
  for (const r of requests) expect([200, 409]).toContain(r.status);
  expect(sessions).toHaveLength(1);
});

test("a completed Stripe session without a webhook refreshes the source before mobile can start", async () => {
  const { sessions, state, time, startWeb, begin, row } = await fixture();
  await startWeb();
  sessions[0]!.status = "complete";
  state.stripe = true;
  time.advance(300000);
  const response = await begin();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "ALREADY_SUBSCRIBED", platform: "web" });
  expect(await row()).toMatchObject({ checkoutId: null, subscriptionSource: "web" });
});

test("a stale Stripe cancellation cannot release a mobile checkout", async () => {
  const { startWeb, sessions, post, begin, sendStripe, state, time, row } = await fixture();
  await startWeb();
  const first = new URL(sessions[0]!.cancel).searchParams.get("cancelCheckout");
  await post("cancel-checkout", { id: first });
  expect((await begin("android")).status).toBe(200);
  await sendStripe("checkout.session.expired", { id: "cs_0", mode: "subscription" });
  time.advance(299999);
  expect((await startWeb()).status).toBe(409);
  state.mobile = "android";
  await post("refresh-subscription");
  expect(await row()).toMatchObject({
    subscriptionSource: "android",
    checkoutId: null,
    checkoutPlatform: null,
  });
});

test("mobile confirmation during Stripe session creation closes the unpublished web checkout", async () => {
  const { client, state, sendRC, sessions, startWeb, row } = await fixture();
  const create = client.checkout.sessions.create;
  Object.assign(client.checkout.sessions, {
    create: async (...args: Parameters<typeof create>) => {
      const session = await create(...args);
      state.mobile = "ios";
      expect((await sendRC()).status).toBe(200);
      return session;
    },
  });
  expect((await startWeb()).status).toBe(409);
  expect(sessions[0]!.status).toBe("expired");
  expect(await row()).toMatchObject({ subscriptionSource: "ios", checkoutId: null });
});

async function delayedMobilePurchase() {
  const f = await fixture();
  expect((await f.begin("ios")).status).toBe(200);
  f.time.advance(300001);
  expect((await f.startWeb()).status).toBe(200);
  expect(f.sessions[0]?.status).toBe("open");
  f.state.mobile = "ios";
  return f;
}

test("a late mobile confirmation closes the already published Stripe session", async () => {
  const f = await delayedMobilePurchase();
  expect((await f.sendRC()).status).toBe(200);
  expect((await f.readPlan()).subscriptionSource).toBe("ios");
  expect(f.sessions[0]?.status).toBe("expired");
  expect(await f.row()).toMatchObject({ checkoutId: null, stripeCheckoutSessionId: null });
});

test("resuming a web checkout checks for an active purchase before returning the URL", async () => {
  const f = await delayedMobilePurchase();
  const response = await f.startWeb();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "ALREADY_SUBSCRIBED", platform: "ios" });
});

test("refresh after a delayed mobile purchase checks the store despite a newer web attempt", async () => {
  const f = await delayedMobilePurchase();
  expect((await f.post("refresh-subscription")).status).toBe(200);
  expect(await f.readPlan()).toMatchObject({ plan: "premium", subscriptionSource: "ios" });
});

test("a paid Checkout session whose subscription ended before sync permits another purchase", async () => {
  const f = await fixture();
  expect((await f.startWeb()).status).toBe(200);
  const completed = {
    id: f.sessions[0]!.id,
    customer: "cus_test",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    subscription: "sub_a",
  };
  Object.assign(f.sessions[0]!, completed);
  const canceled = { id: "sub_a", customer: "cus_test", status: "canceled", livemode: false };
  // Both deliveries arrive after cancellation. The current subscription list is empty.
  Object.assign(f.client.subscriptions, { retrieve: async () => canceled });
  expect((await f.sendStripe("checkout.session.completed", completed)).status).toBe(200);
  expect((await f.sendStripe("customer.subscription.deleted", canceled)).status).toBe(200);
  f.time.advance(31 * 86400000);
  expect((await f.readPlan()).plan).toBe("free");
  expect((await f.begin()).status).toBe(200);
});

test("an expiry webhook during Stripe expiration does not block the replacement", async () => {
  const f = await fixture();
  expect((await f.startWeb()).status).toBe(200);
  f.time.advance(300001);
  const expire = f.client.checkout.sessions.expire;
  Object.assign(f.client.checkout.sessions, {
    expire: async (id: string) => {
      const session = await expire(id);
      const event = await f.sendStripe("checkout.session.expired", { id, mode: "subscription" });
      expect(event.status).toBe(200);
      return session;
    },
  });
  const result = await f.begin();
  expect(result.status).toBe(200);
  expect(await f.row()).toMatchObject({ checkoutPlatform: "ios", stripeCheckoutSessionId: null });
});

async function overlappingSubscriptions() {
  const f = await fixture();
  f.state.stripe = true;
  expect((await f.invoice()).status).toBe(200);
  f.state.mobile = "ios";
  expect((await f.sendRC()).status).toBe(200);
  expect(await f.row()).toMatchObject({ subscriptionSource: "web", subscriptionConflict: "ios" });
  return f;
}

test("a confirmed expiration webhook hands off once, preserving only permanent credits", async () => {
  const f = await overlappingSubscriptions();
  await f.wallet.purchase(f.id, "pack", 10);
  await f.wallet.consume(f.id, f.time.operationId(), 30);
  await f.wallet.reserve(f.id, f.time.operationId(), 20);
  f.time.advance(3600000);
  f.state.stripe = false;
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(0);
  expect(f.reads).toEqual({ stripe: 1, mobile: 1 });
  await f.sendStripe("customer.subscription.deleted");
  expect(await f.wallet.balance(f.id)).toMatchObject({ periodCredits: 80, permanentCredits: 10 });
  expect(await f.readPlan()).toMatchObject({ plan: "premium", subscriptionSource: "ios" });
  expect(await f.claims()).toMatchObject({ plan: "premium", subscriptionSource: "ios" });
  expect(await f.row()).toMatchObject({ subscriptionConflict: null });
  expect(f.reads).toEqual({ stripe: 2, mobile: 2 });
  await f.wallet.consume(f.id, f.time.operationId(), 10);
  await f.sendRC("RENEWAL");
  expect((await f.wallet.balance(f.id)).available).toBe(80);
});

test("refresh checks the competitor only once and returns to free if both subscriptions ended", async () => {
  const f = await overlappingSubscriptions();
  const error = spyOn(f.logger, "error");
  f.state.stripe = false;
  f.state.mobile = null;
  expect((await f.post("refresh-subscription")).status).toBe(200);
  expect(f.reads).toEqual({ stripe: 2, mobile: 2 });
  expect(await f.row()).toMatchObject({ plan: "free", subscriptionSource: null, subscriptionConflict: null });
  expect((await f.wallet.balance(f.id)).available).toBe(0);
  expect(error).not.toHaveBeenCalled();
  expect((await f.begin()).status).toBe(200);
});

test("a delayed Stripe invoice cannot mask a new paid mobile period at handoff", async () => {
  const f = await overlappingSubscriptions();
  f.state.stripe = false;
  f.period.store_transaction_id = "next";
  expect((await f.invoice()).status).toBe(200);
  expect((await f.readPlan()).subscriptionSource).toBe("ios");
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(80);
});

test("a trial handoff expires the previous allowance even if the old receipt reappears", async () => {
  const f = await overlappingSubscriptions();
  f.period.period_type = "trial";
  f.state.stripe = false;
  await f.sendStripe("customer.subscription.deleted");
  expect((await f.readPlan()).subscriptionSource).toBe("ios");
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(0);
  f.state.stripe = true;
  await f.invoice();
  f.state.mobile = null;
  await f.sendRC("EXPIRATION");
  expect((await f.readPlan()).subscriptionSource).toBe("web");
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(0);
});

test("a period deadline alone cannot hand off a subscription Stripe still reports as active", async () => {
  const f = await overlappingSubscriptions();
  f.time.advance(3600000);
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(0);
  expect(await f.row()).toMatchObject({ subscriptionSource: "web", subscriptionConflict: "ios" });
  expect(f.reads.mobile).toBe(1);
  f.state.stripe = false;
  await f.sendStripe("customer.subscription.deleted");
  expect((await f.readPlan()).subscriptionSource).toBe("ios");
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(80);
});

test("a handoff cannot issue the same paid period twice", async () => {
  const f = await overlappingSubscriptions();
  f.state.stripe = false;
  expect((await f.sendStripe("customer.subscription.deleted")).status).toBe(200);
  expect((await f.readPlan()).subscriptionSource).toBe("ios");
  await f.wallet.consume(f.id, f.time.operationId(), 30);
  f.state.stripe = true;
  await f.invoice();
  f.state.mobile = null;
  expect((await f.sendRC("EXPIRATION")).status).toBe(200);
  expect((await f.readPlan()).subscriptionSource).toBe("web");
  expect((await f.wallet.balance(f.id)).periodCredits).toBe(0);
});

for (const reason of ["verification_failed", "ambiguous"]) {
  test("a failed handoff blocks subscription checkout until verified — " + reason, async () => {
    const f = await overlappingSubscriptions();
    const error = spyOn(f.logger, "error");
    const warn = spyOn(f.logger, "warn");
    await f.wallet.purchase(f.id, "pack", 10);
    f.state.stripe = false;
    f.state.outage = reason === "verification_failed";
    f.state.duplicate = reason === "ambiguous";
    expect((await f.sendStripe("customer.subscription.deleted")).status).toBe(200);
    expect(await f.row()).toMatchObject({
      plan: "free",
      subscriptionSource: null,
      subscriptionConflict: "ios",
    });
    expect(await f.wallet.balance(f.id)).toMatchObject({ periodCredits: 0, permanentCredits: 10 });
    expect((await f.readPlan()).plan).toBe("free");
    for (const checkout of [f.begin, f.startWeb]) {
      const result = await checkout();
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ code: "SUBSCRIPTION_CONFLICT", platform: "ios" });
    }
    expect(f.sessions).toHaveLength(0);
    expect(f.reads.mobile).toBe(2);
    await f.sendStripe("customer.subscription.deleted");
    if (f.state.duplicate) await f.sendRC();
    expect((await f.row())?.subscriptionConflict).toBe("ios");
    expect(error.mock.calls.map(([, fields]) => fields)).toEqual([
      { event: "subscription_handoff_failed", userId: f.id, previous: "web", conflicting: "ios", reason },
    ]);
    expect(warn).not.toHaveBeenCalled();
    f.state.outage = false;
    f.state.duplicate = false;
    expect((await f.post("refresh-subscription")).status).toBe(200);
    expect(await f.row()).toMatchObject({ subscriptionSource: "ios", subscriptionConflict: null });
    expect(await f.wallet.balance(f.id)).toMatchObject({ periodCredits: 80, permanentCredits: 10 });
  });
}

test("a concurrent renewal wins over a stale handoff without granting another allowance", async () => {
  const f = await fixture();
  f.state.mobile = "ios";
  await f.sendRC();
  await f.wallet.consume(f.id, f.time.operationId(), 20);
  f.state.stripe = true;
  await f.invoice();
  const list = f.client.subscriptions.list;
  Object.assign(f.client.subscriptions, {
    list: async () => {
      f.state.mobile = "ios";
      expect((await f.sendRC("RENEWAL")).status).toBe(200);
      return list({});
    },
  });
  f.state.mobile = null;
  expect((await f.sendRC("EXPIRATION")).status).toBe(503);
  expect(await f.row()).toMatchObject({ subscriptionSource: "ios", subscriptionConflict: "web" });
  expect((await f.wallet.balance(f.id)).available).toBe(60);
});

test("the same RevenueCat lookup confirms a sole remaining mobile subscription", async () => {
  const f = await fixture();
  f.state.mobile = "ios";
  await f.sendRC();
  await f.wallet.consume(f.id, f.time.operationId(), 20);
  f.state.duplicate = true;
  await f.sendRC();
  f.state.duplicate = false;
  f.state.mobile = "android";
  expect((await f.sendRC("EXPIRATION")).status).toBe(200);
  expect(await f.row()).toMatchObject({ subscriptionSource: "android", subscriptionConflict: null });
  expect(f.reads).toEqual({ stripe: 0, mobile: 3 });
  expect((await f.wallet.balance(f.id)).available).toBe(80);
});

for (const outcome of ["release", "settle", "timeout"]) {
  test("a competing purchase cannot divert a hold during interrupted access — " + outcome, async () => {
    const f = await fixture();
    f.state.stripe = true;
    expect((await f.invoice()).status).toBe(200);
    const job = f.time.operationId();
    await f.wallet.reserve(f.id, job, 20);
    f.state.mobile = "ios";
    expect((await f.sendRC()).status).toBe(200);
    expect((await f.wallet.balance(f.id)).available).toBe(60);

    const list = f.client.subscriptions.list;
    const pastDue = { id: "sub_a", customer: "cus_test", status: "past_due", livemode: false };
    Object.assign(f.client.subscriptions, { list: async () => ({ data: [pastDue], has_more: false }) });
    expect((await f.sendStripe("customer.subscription.updated", pastDue)).status).toBe(200);
    expect((await f.sendRC("RENEWAL")).status).toBe(200);
    expect((await f.readPlan()).plan).toBe("free");
    expect((await f.startWeb()).status).toBe(409);
    if (outcome === "release") await f.wallet.release(f.id, job);
    if (outcome === "settle") await f.wallet.settle(f.id, job, 5);
    if (outcome === "timeout") f.time.advance(900000);
    expect(await f.wallet.balance(f.id)).toMatchObject({ available: 0, reservedCredits: 0 });

    Object.assign(f.client.subscriptions, { list });
    expect((await f.sendStripe("customer.subscription.updated")).status).toBe(200);
    expect((await f.invoice()).status).toBe(200);
    expect((await f.readPlan()).subscriptionSource).toBe("web");
    expect(await f.wallet.balance(f.id)).toMatchObject({
      periodCredits: outcome === "settle" ? 75 : 80,
      permanentCredits: 0,
      reservedCredits: 0,
    });
  });
}

test("a replaced allowance cannot be restored by a replay, a release or a refund reversal", async () => {
  const f = await fixture();
  f.state.stripe = true;
  await f.invoice();
  await f.wallet.purchase(f.id, "pack", 10);
  const oldHold = f.time.operationId();
  await f.wallet.reserve(f.id, oldHold, 20);
  f.state.stripe = false;
  await f.sendStripe("customer.subscription.deleted");
  f.state.mobile = "ios";
  await f.sendRC();
  await f.wallet.consume(f.id, f.time.operationId(), 25);
  await f.wallet.release(f.id, oldHold);
  await f.wallet.refund(f.id, "stripe:in_paid");
  await f.wallet.refund(f.id, {
    reference: "stripe:in_paid",
    paymentAmount: 1,
    refundAmount: 0,
    adjustedAt: +f.time.now() + 1,
  });
  expect(await f.wallet.balance(f.id)).toMatchObject({ periodCredits: 55, permanentCredits: 10 });
  f.state.mobile = null;
  await f.sendRC("EXPIRATION");
  f.state.stripe = true;
  expect((await f.invoice()).status).toBe(200);
  expect(await f.wallet.balance(f.id)).toMatchObject({ periodCredits: 0, permanentCredits: 10 });
});

test("multiple active Stripe subscriptions on first sync warn once and never pick a plan by list order", async () => {
  const f = await fixture();
  const warn = spyOn(f.logger, "warn");
  f.state.stripe = true;
  const list = f.client.subscriptions.list;
  const {
    data: [sub],
  } = await list({});
  const data = [sub, { ...sub, id: "sub_b" }];
  Object.assign(f.client.subscriptions, { list: async () => ({ data, has_more: false }) });
  expect((await f.invoice()).status).toBe(200);
  data.reverse();
  expect((await f.sendStripe("customer.subscription.updated")).status).toBe(200);
  expect((await f.begin()).status).toBe(409);
  expect(await f.row()).toMatchObject({ plan: "free", subscriptionConflict: "web", subscriptionId: null });
  expect((await f.wallet.balance(f.id)).available).toBe(0);
  expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([
    { event: "subscription_conflict", userId: f.id, active: null, conflicting: "web" },
  ]);
  Object.assign(f.client.subscriptions, { list });
  expect((await f.sendStripe("customer.subscription.updated")).status).toBe(200);
  expect(await f.row()).toMatchObject({ subscriptionConflict: null, subscriptionId: "sub_a" });
  expect((await f.wallet.balance(f.id)).available).toBe(80);
});

test("an Android payment visible alongside the selected iOS entitlement flags the conflict", async () => {
  const f = await fixture();
  f.state.mobile = "ios";
  expect((await f.sendRC()).status).toBe(200);
  f.state.duplicate = true;
  const event = {
    type: "INITIAL_PURCHASE",
    environment: "SANDBOX",
    app_user_id: f.id,
    product_id: "android:monthly",
    transaction_id: "one",
    store: "PLAY_STORE",
    purchased_at_ms: +f.time.now(),
    expiration_at_ms: +f.time.now() + 7200000,
    price: 10,
  };
  const send = () => f.request("/revenuecat/webhook", { event }, { authorization: "Bearer " + token });
  const statuses = [(await send()).status, (await send()).status];
  const row = await f.row();
  expect({
    statuses,
    source: row?.subscriptionSource,
    conflict: row?.subscriptionConflict,
    available: (await f.wallet.balance(f.id)).available,
  }).toEqual({ statuses: [200, 200], source: "ios", conflict: "android", available: 80 });
});

/* Period boundaries, retries and payment ordering */
type Fixture = Awaited<ReturnType<typeof fixture>>;
const available = async (f: Fixture) => (await f.wallet.balance(f.id)).available;
test("confirmed provider handoff then stale notification", async () => {
  const f = await fixture();
  f.state.stripe = true;
  await f.invoice();
  f.state.mobile = "ios";
  await f.sendRC();
  f.state.stripe = false;
  await f.sendStripe("customer.subscription.deleted");
  await f.wallet.consume(f.id, f.time.operationId(), 15);
  await f.sendStripe("customer.subscription.deleted");

  expect([(await f.readPlan()).subscriptionSource, await available(f)]).toEqual(["ios", 65]);
});
test("future web period cannot replace confirmed mobile owner", async () => {
  const f = await fixture();
  f.state.stripe = true;
  await f.invoice();
  f.state.mobile = "ios";
  await f.sendRC();
  const item = f.sub.items.data[0]!;
  item.current_period_start = item.current_period_end;
  item.current_period_end += 3600;
  await f.sendStripe("customer.subscription.updated");
  f.state.stripe = false;
  await f.sendStripe("customer.subscription.deleted");
  const now = [(await f.readPlan()).subscriptionSource, await available(f)];
  f.time.advance(3600_000);

  expect([now, [(await f.readPlan()).subscriptionSource, await available(f)]]).toEqual([
    ["ios", 80],
    ["ios", 80],
  ]);
});
