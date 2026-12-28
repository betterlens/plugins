import { generateKeyPairSync } from "node:crypto";
import { expect, test, setSystemTime, onTestFinished, spyOn } from "bun:test";
import Stripe from "stripe";
import { billing, verifyLicense } from "../src/index.js";
import { setup } from "../../../tests/helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const product = "desktop-app";
const fingerprint = "a".repeat(64);
const other = "b".repeat(64);
const secret = "whsec_local_test";
const customer = "cus_one";
const start = Math.floor(Date.now() / 1000) - 60;

function subscription(id: string, type = "desktop", interval = "year") {
  const item = {
    id: "si_" + id,
    price: { id: "price_" + type, product: "prod_" + type, recurring: { interval, interval_count: 1 } },
    quantity: 1,
    current_period_start: start,
    current_period_end: start + 86400,
  };
  return {
    id,
    customer,
    livemode: false,
    status: "active",
    cancel_at: null as number | null,
    cancel_at_period_end: false,
    items: { data: [item], has_more: false },
    latest_invoice: {
      id: "in_" + id,
      customer,
      livemode: false,
      amount_paid: 9900,
      status: "paid",
      parent: { subscription_details: { subscription: id } },
      lines: {
        data: [
          {
            parent: { subscription_item_details: { subscription_item: item.id, proration: false } },
            amount: 9900,
            discount_amounts: [] as { amount: number }[],
            pricing: { price_details: { product: item.price.product } },
            period: { start, end: item.current_period_end },
          },
        ],
      },
    },
  };
}

/* Exercise signed webhook requests through Better Auth. Only provider calls are simulated. */
async function fixture(mixed = false, limits = false) {
  const client = new Stripe("sk_test_mock", {
    host: "127.0.0.1",
    port: 1,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  const licenses = { pro: { stripe: { product: "prod_desktop", price: "price_desktop" } } };
  const providers = {
    stripe: {
      client, livemode: false, allowPromotionCodes: true,
      returnUrl: "https://example.test/license", webhookSecret: secret,
    },
  };
  const payments = billing({
    catalog: {
      licenses,
      ...(mixed && {
        subscriptions: {
          pro: {
            stripe: { product: "prod_saas", price: "price_saas" },
            credits: 0,
          },
        },
      }),
    },
    providers,
    licenses: { product, privateKey },
  });
  const { request, user, adapter } = await setup([payments], undefined, { rateLimit: { enabled: limits } });
  const signup = await request("/sign-up/email", {
    name: "Test",
    email: "one@example.org",
    password: "local-only",
  });
  const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  const id = (await signup.json()).user.id as string;
  const first = subscription("sub_1");
  const second = subscription("sub_2", "desktop", "month");
  const plan = subscription("sub_3", "saas", "month");
  const subs = [first, second];
  const sessions: { id: string; url: string; status: string; subscription: string; price: string }[] = [];
  const charge = { id: "ch_1", status: "succeeded", customer, payment_intent: "pi_1", refunded: false };
  const initialInvoice = structuredClone(first.latest_invoice);

  Object.assign(client.customers, { create: async () => ({ id: customer, livemode: false }) });
  Object.assign(client.checkout.sessions, {
    create: async (args: Stripe.Checkout.SessionCreateParams, opts: Stripe.RequestOptions) => {
      expect(args.mode).toBe("subscription");
      if (args.line_items![0]!.price === "price_desktop") {
        expect(args.allow_promotion_codes).toBeUndefined();
        expect(args.payment_method_collection).toBeUndefined();
      }
      expect(args.customer).toBe(customer);
      expect(args.line_items![0]!.quantity).toBe(1);
      expect(opts.idempotencyKey).toBeTruthy();
      const session = {
        id: "cs_" + sessions.length,
        url: "https://checkout.test/" + sessions.length,
        status: "open",
        subscription: first.id,
        price: args.line_items![0]!.price!,
      };
      sessions.push(session);
      return { ...session, livemode: false };
    },
    retrieve: async (sid: string) => {
      const session = sessions.find((s) => s.id === sid)!;
      return {
        ...session,
        mode: "subscription",
        customer,
        livemode: false,
        line_items: { data: [{ price: { id: session.price } }] },
      };
    },
    expire: async (sid: string) => {
      const session = sessions.find((s) => s.id === sid)!;
      session.status = "expired";
      return session;
    },
    list: async () => ({ data: [] }),
  });
  Object.assign(client.subscriptions, {
    list: async () => ({ data: subs, has_more: false }),
    retrieve: async (sid: string) => structuredClone(subs.find((s) => s.id === sid)!),
  });
  Object.assign(client.charges, { retrieve: async () => charge });
  Object.assign(client.invoices, { retrieve: async () => initialInvoice });
  Object.assign(client.invoicePayments, {
    list: async ({ invoice }: Stripe.InvoicePaymentListParams) => ({
      data: [
        {
          invoice: invoice ?? initialInvoice.id,
          payment: {
            payment_intent: {
              latest_charge: { ...charge, refunded: invoice === initialInvoice.id && charge.refunded },
            },
          },
        },
      ],
      has_more: false,
    }),
  });
  Object.assign(client.billingPortal.sessions, {
    create: async (args: { customer: string }) => {
      expect(args.customer).toBe(customer);
      return { url: "https://portal.test", livemode: false };
    },
  });
  async function send(type: string, object: object) {
    const body = {
      id: "evt_" + crypto.randomUUID(),
      type,
      livemode: false,
      created: start,
      data: { object },
    };
    const signature = await client.webhooks.generateTestHeaderStringAsync({
      payload: JSON.stringify(body),
      secret,
    });
    return request("/stripe/webhook", body, { "stripe-signature": signature });
  }
  const checkout = () => request("/stripe/checkout", { license: "pro" }, headers);
  const completed = (sub = first, index = 0) =>
    send("checkout.session.completed", {
      id: "cs_" + index,
      mode: "subscription",
      subscription: sub.id,
      customer,
    });
  const list = async () => (await payments.licenses.list(id)).items;
  const activate = (code: string, fp = fingerprint) =>
    request(
      "/licenses/activate",
      { code, fingerprint: fp, deviceName: "Laptop" },
      { "x-forwarded-for": "192.0.2.21" },
    );
  return {
    payments,
    id,
    sessions,
    checkout,
    charge,
    initialInvoice,
    send,
    first,
    second,
    plan,
    subs,
    user,
    adapter,
    request,
    headers,
    client,
    completed,
    list,
    activate,
  };
}

test("checkout and codes belong to the signed-in customer, without an account plan or wallet", async () => {
  const f = await fixture();
  expect("billingWallets" in f.payments.schema).toBe(false);
  expect("plan" in f.payments.schema.billingAccounts!.fields).toBe(false);
  expect((await f.request("/stripe/checkout", { license: "pro" })).status).toBe(401);
  expect((await f.request("/licenses/list")).status).toBe(401);
  expect(
    (await f.request("/stripe/checkout", { license: "pro", renew: new Date().toISOString() }, f.headers))
      .status,
  ).toBe(400);
  expect((await f.request("/stripe/checkout", { license: "pro", quantity: 2 }, f.headers)).status).toBe(400);
  expect((await f.checkout()).status).toBe(200);
  expect(f.sessions[0]!.price).toBe("price_desktop");
  expect(await f.list()).toEqual([]);
  expect((await f.completed()).status).toBe(200);
  const [row] = await f.list();
  expect(row).toMatchObject({ license: "pro", status: "active", activated: false });
  expect(row!.code).toBeString();
  const response = await f.request("/licenses/list", undefined, f.headers);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect((await response.json()).items[0].code).toBe(row!.code);
  const stored = await f.adapter.findMany({ model: "billingLicenses" });
  expect(JSON.stringify(stored)).not.toContain(row!.code!);
  expect((await f.payments.licenses.list((await f.user("two@example.org")).id)).items).toEqual([]);
  expect((await f.request("/licenses/list?userId=other", undefined, f.headers)).status).toBe(400);
  expect((await f.request("/licenses/get", undefined, f.headers)).status).toBe(404);
  expect((await f.request("/licenses/certificate", undefined, f.headers)).status).toBe(404);
  expect(await (await f.request("/stripe/portal", {}, f.headers)).json()).toEqual({
    url: "https://portal.test",
  });
});

test("one fingerprint wins first activation, same device retries, signed certificate pins device and product", async () => {
  const f = await fixture();
  await f.checkout();
  await f.completed();
  const [row] = await f.list();
  const code = row!.code!;
  const responses = await Promise.all([f.activate(code), f.activate(code, other)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 403]);
  const winner = responses[0].ok ? fingerprint : other;
  const loser = winner === fingerprint ? other : fingerprint;
  const expected = { publicKey, product, fingerprint: winner };
  const { token } = await (await f.activate(code, winner)).json();
  expect(await verifyLicense(token, expected)).toEqual({
    id: row!.id,
    license: "pro",
    fingerprint: winner,
    expiresAt: row!.expiresAt,
  });
  await expect(verifyLicense(token, { ...expected, product: "another" })).rejects.toThrow();
  await expect(verifyLicense(token, { ...expected, fingerprint: loser })).rejects.toThrow();
  await expect(
    verifyLicense(token.split(".")[0] + ".e30." + token.split(".")[2], expected),
  ).rejects.toThrow();
  expect((await f.list())[0]).toMatchObject({ deviceName: "Laptop", activated: true });
  expect((await f.activate(code, loser)).status).toBe(403);
  expect((await f.activate("x".repeat(32))).status).toBe(403);
  expect((await f.activate(code, "bad")).status).toBe(400);
});

test("automatic renewal keeps the code and device, independent of another subscription for the same product", async () => {
  const f = await fixture();
  await f.checkout();
  const duplicate = await Promise.all([f.completed(), f.send("invoice.paid", f.initialInvoice)]);
  expect(duplicate.map((r) => r.status)).toEqual([200, 200]);
  const [first] = await f.list();
  await f.activate(first!.code!);
  expect((await f.checkout()).status).toBe(200);
  expect((await f.completed(f.second, 1)).status).toBe(200);
  const two = await f.list();
  expect(two).toHaveLength(2);
  const second = two.find((row) => row.id !== first!.id)!;
  expect(second.code).not.toBe(first!.code);
  expect((await f.activate(second.code!, other)).status).toBe(200);
  const item = f.first.items.data[0]!;
  item.current_period_start = item.current_period_end;
  item.current_period_end += 365 * 86400;
  await f.send("customer.subscription.updated", f.first);
  expect((await f.list()).find((row) => row.id === first!.id)!.code).toBeNull();
  f.first.latest_invoice.id = "in_renewal";
  f.first.latest_invoice.lines.data[0]!.period = {
    start: item.current_period_start,
    end: item.current_period_end,
  };
  expect((await f.send("invoice.paid", f.first.latest_invoice)).status).toBe(200);
  await f.send("invoice.paid", f.initialInvoice);
  const renewed = (await f.list()).find((row) => row.id === first!.id)!;
  expect(renewed.code).toBe(first!.code);
  expect(+renewed.expiresAt).toBe(item.current_period_end * 1000);
  expect((await f.activate(first!.code!, other)).status).toBe(403);
  const { token } = await (await f.activate(first!.code!)).json();
  expect((await verifyLicense(token, { publicKey, product, fingerprint })).expiresAt).toEqual(
    renewed.expiresAt,
  );
  f.charge.refunded = true;
  await f.send("charge.refunded", f.charge);
  expect((await f.list()).find((row) => row.id === first!.id)!.status).toBe("active");
  expect((await f.list()).find((row) => row.id === second.id)!.expiresAt).toEqual(second.expiresAt);
});

test("a refund before checkout is honored, reversal restores access and cancellation caps expiry", async () => {
  const f = await fixture();
  await f.checkout();
  f.charge.refunded = true;
  expect((await f.send("charge.refunded", f.charge)).status).toBe(200);
  await f.completed();
  expect((await f.list())[0]).toMatchObject({ status: "refunded", code: null });
  f.charge.refunded = false;
  await f.send("refund.failed", { charge: "ch_1" });
  const code = (await f.list())[0]!.code!;
  f.first.cancel_at = start + 3600;
  await f.send("customer.subscription.updated", f.first);
  expect((await f.list())[0]).toMatchObject({
    cancelAtPeriodEnd: true,
    expiresAt: new Date((start + 3600) * 1000),
  });
  f.first.status = "canceled";
  await f.send("customer.subscription.deleted", f.first);
  expect((await f.activate(code)).status).toBe(403);
  expect((await f.list())[0]!.status).toBe("canceled");
});

test("activation requires a verified active and paid subscription, even on delayed or repeated events", async () => {
  const f = await fixture();
  await f.checkout();
  f.first.customer = "cus_other";
  expect((await f.completed()).status).toBe(503);
  f.first.customer = customer;
  f.first.items.data[0]!.quantity = 2;
  expect((await f.completed()).status).toBe(503);
  expect(await f.list()).toEqual([]);
  f.first.items.data[0]!.quantity = 1;
  f.first.latest_invoice.status = "open";
  await f.completed();
  expect((await f.list())[0]!.code).toBeNull();
  f.first.latest_invoice.status = "paid";
  const line = f.first.latest_invoice.lines.data[0]!;
  line.discount_amounts = [{ amount: line.amount }];
  expect((await f.send("invoice.paid", f.first.latest_invoice)).status).toBe(200);
  expect((await f.list())[0]!.code).toBeNull();
  line.discount_amounts = [{ amount: 100 }];
  await f.send("invoice.paid", f.first.latest_invoice);
  const code = (await f.list())[0]!.code!;
  for (const status of ["paused", "past_due", "unpaid", "incomplete", "trialing"]) {
    f.first.status = status;
    await f.send("customer.subscription.updated", f.first);
    expect((await f.activate(code)).status).toBe(403);
  }
  f.first.status = "active";
  f.first.items.data[0]!.current_period_end = start + 1;
  await f.send("customer.subscription.updated", f.first);
  expect((await f.list())[0]!.status).toBe("expired");
  expect((await f.activate(code)).status).toBe(403);
});

test("recurring licenses coexist with an annual access-only plan, including separate products named pro", async () => {
  const f = await fixture(true);
  await f.checkout();
  await f.completed();
  await f.send("customer.subscription.created", f.second);
  expect((await f.request("/stripe/checkout", { subscription: "pro" }, f.headers)).status).toBe(200);
  expect(f.sessions[1]!.price).toBe("price_saas");
  f.plan.items.data[0]!.price.recurring.interval = "year";
  f.subs.push(f.plan);
  expect((await f.completed(f.plan, 1)).status).toBe(200);
  const readPlan = async () => (await f.request("/billing/subscription", undefined, f.headers)).json();
  expect((await readPlan()).plan).toBe("pro");
  expect((await f.list()).length).toBe(2);
  expect((await f.checkout()).status).toBe(200);
  f.second.status = "canceled";
  await f.send("customer.subscription.deleted", f.second);
  expect((await readPlan()).plan).toBe("pro");
  expect((await f.request("/stripe/checkout", { subscription: "pro" }, f.headers)).status).toBe(409);
});

test("parallel checkout retries share one URL and recover a completed session before a new purchase", async () => {
  const f = await fixture();
  const results = await Promise.all([f.checkout(), f.checkout()]);
  expect(results.map((r) => r.status)).toContain(200);
  expect(await (await f.checkout()).json()).toEqual({ url: f.sessions[0]!.url });
  expect(f.sessions).toHaveLength(1);
  f.sessions[0]!.status = "complete";
  expect((await f.checkout()).status).toBe(409);
  expect(await f.list()).toHaveLength(1);
  expect((await f.checkout()).status).toBe(200);
  await f.send("checkout.session.expired", { id: "cs_0" });
  expect(await (await f.checkout()).json()).toEqual({ url: f.sessions[1]!.url });
});

test("a delayed successful read cannot overwrite cancellation and offline certificates expire", async () => {
  const f = await fixture();
  await f.checkout();
  await f.completed();
  const [license] = await f.list();
  const { token } = await (await f.activate(license!.code!)).json();
  const previous = structuredClone(f.first);
  let stale = true;
  Object.assign(f.client.subscriptions, {
    retrieve: async () => {
      if (!stale) return f.first;
      stale = false;
      f.first.status = "canceled";
      expect((await f.send("customer.subscription.deleted", f.first)).status).toBe(200);
      return previous;
    },
  });
  expect((await f.send("invoice.paid", f.initialInvoice)).status).toBe(200);
  expect((await f.list())[0]!.status).toBe("canceled");
  onTestFinished(() => setSystemTime());
  setSystemTime(license!.expiresAt);
  await expect(verifyLicense(token, { publicKey, product, fingerprint })).rejects.toThrow("exp");
});

test("Better Auth rate limits public activations per IP", async () => {
  const f = await fixture(false, true);
  for (let i = 0; i < 10; i++) expect((await f.activate("x".repeat(32))).status).toBe(403);
  expect((await f.activate("x".repeat(32))).status).toBe(429);
});

test("activation protects database capacity even when the host IP limiter is off", async () => {
  const f = await fixture();
  const code = "x".repeat(32);
  const gate = Promise.withResolvers<void>();
  const full = Promise.withResolvers<void>();
  const lookup = f.adapter.findOne.bind(f.adapter);
  let started = 0;
  f.adapter.findOne = async (q) => {
    if (++started === 4) full.resolve();
    if (started <= 4) await gate.promise;
    return lookup(q);
  };
  const pending = Array.from({ length: 4 }, () => f.activate(code));
  try {
    await full.promise;
    expect((await f.activate(code)).status).toBe(429);
    expect(started).toBe(4);
  } finally {
    gate.resolve();
  }
  for (const response of await Promise.all(pending)) expect(response.status).toBe(403);
  expect((await f.activate(code)).status).toBe(403);
});

test("cross-IP activation budget expires after one minute", async () => {
  const f = await fixture();
  const reads = spyOn(f.adapter, "findOne");
  const start = Date.now();
  onTestFinished(() => setSystemTime());
  setSystemTime(start);
  const tryCode = (i: number) =>
    f.request(
      "/licenses/activate",
      { code: "x".repeat(32), fingerprint },
      { "x-forwarded-for": "192.0.2." + i },
    );
  for (let i = 1; i <= 100; i++) expect((await tryCode(i)).status).toBe(403);
  const excess = await tryCode(101);
  expect(excess.status).toBe(429);
  expect(excess.headers.get("x-retry-after")).toBe("60");
  expect(reads).toHaveBeenCalledTimes(100);
  setSystemTime(start + 60_000);
  expect((await tryCode(102)).status).toBe(403);
});
