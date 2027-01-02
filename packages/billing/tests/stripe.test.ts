import { expect, test } from "bun:test";
import { jwt } from "better-auth/plugins";
import Stripe from "stripe";
import { billing as createBilling } from "../src/index.js";
import { clock, setup } from "../../../tests/helpers.js";

const returnUrl = "https://app.example.org/billing";

async function fixture(paidPrice: 10 | 15 = 15) {
  const stripeClient = new Stripe("sk_test_mock", {
    host: "127.0.0.1",
    port: 1,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  const secret = "whsec_local_test_only";
  const time = clock();
  const config = {
    subscriptions: {
      equal: { credits: 60, stripe: { product: "prod_equal", price: "price_equal" } },
      pro: { credits: 60, stripe: { product: "prod_pro", price: "price_pro_15" } },
      plus: { credits: 30, stripe: { product: "prod_plus", price: "price_plus" } },
      basic: { credits: 0, stripe: { product: "prod_basic", price: "price_basic" } },
    },
    packs: { small: { credits: 10, stripe: { product: "prod_pack", price: "price_pack" } } },
  };
  const billing = createBilling({
    catalog: config,
    credits: { now: time.now },
    providers: {
      stripe: {
        client: stripeClient,
        webhookSecret: secret,
        livemode: false,
        returnUrl,
      },
    },
  });
  const wallet = billing.credits;
  const plugin = billing.stripe;
  const tokens = jwt({ jwt: { definePayload: ({ user }) => billing.claims(user) } });
  const { request, adapter, auth, user } = await setup([billing, tokens]);
  const signup = await request("/sign-up/email", {
    email: "customer@example.org",
    name: "Customer",
    password: "testing-123",
  });
  const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  const {
    user: { id },
  } = (await auth.api.getSession({ headers: new Headers(headers) }))!;
  const readPlan = () => billing.subscriptions.get(id);
  const plan = async () => {
    const current = await readPlan();
    const name: "free" | "plus" | "pro" | "basic" | "equal" = current.plan;
    // @ts-expect-error The subscription getter preserves the app's literal plan names.
    const invalid: "outside" = current.plan;
    void invalid;
    return name;
  };
  const token = async () => {
    const body = await auth.api.getToken({ headers: new Headers(headers) });
    return (await auth.api.verifyJWT({ body })).payload;
  };
  const customer = "cus_123";
  const link = (stripeCustomerId: string | null) =>
    adapter.update({
      model: "billingAccounts",
      where: [{ field: "userId", value: id }],
      update: { stripeCustomerId },
    });
  await adapter.create({ model: "billingAccounts", data: { userId: id, stripeCustomerId: customer } });
  const start = Math.floor(+time.now() / 1000);
  const item = {
    id: "si_1",
    subscription: "sub_1",
    price: {
      id: "price_pro_" + paidPrice,
      product: "prod_pro",
      recurring: { interval: "month", interval_count: 1 },
    },
    quantity: 1,
    current_period_start: start,
    current_period_end: start + 2000,
  };
  const line = {
    parent: {
      subscription_item_details: { subscription: "sub_1", subscription_item: item.id, proration: false },
    },
    pricing: { price_details: { price: item.price.id, product: item.price.product } },
    period: { start, end: start + 2000 },
    amount: paidPrice * 100,
    discount_amounts: [] as { amount: number }[],
  };
  const invoice = {
    object: "invoice",
    id: "in_first",
    customer,
    status: "paid",
    billing_reason: "subscription_create",
    amount_paid: line.amount,
    parent: { subscription_details: { subscription: "sub_1" } },
    lines: { data: [line], has_more: false },
  };
  const sub = {
    object: "subscription",
    livemode: false,
    customer,
    id: "sub_1",
    status: "active",
    metadata: {},
    cancel_at: null as number | null,
    items: { data: [item] },
  };
  let reads = 0;
  const subscriptions = [sub];
  Object.assign(stripeClient.subscriptions, {
    list: async (params: { customer: string }) => {
      reads++;
      expect(params.customer).toBe(customer);
      return { data: structuredClone(subscriptions.filter((s) => s.status !== "canceled")), has_more: false };
    },
  });
  const charges = {
    ch_sub: {
      id: "ch_sub",
      customer,
      payment_intent: "pi_sub",
      amount: line.amount,
      amount_refunded: line.amount,
    },
    ch_pack: { id: "ch_pack", customer, payment_intent: "pi_pack", amount: 200, amount_refunded: 50 },
  };
  Object.assign(stripeClient.charges, {
    retrieve: async (id: keyof typeof charges) => charges[id],
  });
  Object.assign(stripeClient.invoicePayments, {
    list: async ({ payment }: { payment: { payment_intent: string } }) => ({
      data: payment.payment_intent === "pi_sub" ? [{ invoice: "in_first" }] : [],
    }),
  });
  const pack = { quantity: 2, price: { id: "price_pack", product: "prod_pack" } };
  Object.assign(stripeClient.checkout.sessions, {
    list: async ({ payment_intent }: { payment_intent: string }) => ({
      data: payment_intent === "pi_pack" ? [{ id: "cs_1", mode: "payment", customer }] : [],
    }),
    listLineItems: async () => ({ data: [pack], has_more: false }),
  });
  async function send(type: string, object: unknown, valid = true, livemode = false) {
    const body = {
      created: Math.floor(+time.now() / 1000),
      id: "evt_" + crypto.randomUUID(),
      object: "event",
      type,
      data: { object },
      livemode,
    };
    const signature = await stripeClient.webhooks.generateTestHeaderStringAsync({
      payload: JSON.stringify(body),
      secret: valid ? secret : "wrong",
    });
    return request("/stripe/webhook", body, { "stripe-signature": signature });
  }
  return {
    id,
    wallet,
    sub,
    invoice,
    line,
    item,
    send,
    adapter,
    pack,
    plan,
    link,
    time,
    reads: () => reads,
    charges,
    subscriptions,
    user,
    plugin,
    readPlan,
    token,
    stripeClient,
    request,
    headers,
  };
}

test("signed events refresh from Stripe and paid cycles grant once", async () => {
  const { id, wallet, sub, invoice, item, line, send, adapter, plan, reads, time } = await fixture();
  expect((await send("invoice.paid", invoice, false)).status).toBe(400);
  expect((await send("invoice.paid", invoice, true, true)).status).toBe(200);
  expect(reads()).toBe(0);
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  expect(
    await adapter.findOne({ model: "billingPeriods", where: [{ field: "userId", value: id }] }),
  ).toMatchObject({
    plan: "pro",
  });
  expect(await plan()).toBe("pro");
  expect(reads()).toBe(1);
  expect((await wallet.balance(id)).available).toBe(0);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  await wallet.consume(id, time.operationId(), 25);
  expect(
    (await send("customer.subscription.deleted", { ...sub, id: "sub_old", status: "canceled" })).status,
  ).toBe(200);
  expect((await wallet.balance(id)).available).toBe(35);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(35);
  time.advance(2_000_000);
  item.current_period_start += 2000;
  item.current_period_end += 2000;
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  // A delayed invoice cannot fund the next period.
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  line.period = { start: item.current_period_start, end: item.current_period_end };
  invoice.billing_reason = "subscription_cycle";
  invoice.id = "in_renewal";
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(60);
  sub.status = "canceled";
  expect((await send("customer.subscription.deleted", sub)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
});

test("a delayed active event cannot resurrect a canceled plan, JWT or unused credits", async () => {
  const { send, sub, invoice, plan, token, wallet, id, time } = await fixture();
  const active = structuredClone(sub);
  await send("customer.subscription.created", active);
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 10);
  expect((await wallet.balance(id)).available).toBe(50);
  sub.status = "canceled";
  expect((await send("customer.subscription.deleted", sub)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await send("customer.subscription.updated", active)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await token())?.plan).toBe("free");
  expect(await wallet.balance(id)).toMatchObject({ available: 0, periodExpiresAt: null });
});

test("a failed subscription write requests redelivery, then the retry revokes access", async () => {
  const { send, sub, invoice, adapter, plan, wallet, id } = await fixture();
  await send("invoice.paid", invoice);
  expect(await plan()).toBe("pro");
  sub.status = "canceled";
  const transaction = adapter.transaction;
  adapter.transaction = async () => {
    throw new Error("database unavailable");
  };
  try {
    expect((await send("customer.subscription.deleted", sub)).status).toBe(503);
  } finally {
    adapter.transaction = transaction;
  }
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(60);
  expect((await send("customer.subscription.deleted", sub)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
});

test("a provider outage preserves the last valid access and requests a retry", async () => {
  const { send, sub, invoice, stripeClient, wallet, id, plan } = await fixture();
  await send("invoice.paid", invoice);
  Object.assign(stripeClient.subscriptions, {
    list: async () => {
      throw new Error("offline");
    },
  });
  expect((await send("customer.subscription.updated", sub)).status).toBe(503);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(60);
});

test("a subscriber on the previous Stripe price keeps the plan and receives one allowance per renewal", async () => {
  const { id, wallet, send, sub, item, invoice, line, time, plan } = await fixture(10);
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  await wallet.consume(id, time.operationId(), 20);
  time.advance(500000);
  item.current_period_start += 500;
  item.current_period_end = item.current_period_start + 30 * 86400;
  invoice.id = "in_renewal";
  invoice.billing_reason = "subscription_cycle";
  line.period = { start: item.current_period_start, end: item.current_period_end };
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect(await plan()).toBe("pro");
  expect((await wallet.consume(id, time.operationId(), 5)).available).toBe(55);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(55);
});

test("incompatible invoice formats fail visibly and a corrected delivery funds the period once", async () => {
  const { id, wallet, send, invoice, line, sub } = await fixture();
  const legacy = { ...invoice, parent: undefined, subscription: sub.id };
  expect((await send("invoice.paid", legacy)).status).toBe(503);
  for (const invalid of [
    { ...line, parent: undefined },
    { ...line, pricing: undefined },
  ]) {
    const broken = { ...invoice, lines: { data: [invalid], has_more: false } };
    expect((await send("invoice.paid", broken)).status).toBe(503);
  }
  const standalone = { ...invoice, parent: null, billing_reason: "manual" };
  expect((await send("invoice.paid", standalone)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(60);
});

test("a paid plan change replaces a delayed base payment with a fresh quota", async () => {
  const { id, wallet, send, invoice, line, plan, sub, time } = await fixture();
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  const proration = structuredClone(invoice);
  proration.billing_reason = "subscription_update";
  proration.lines.data[0]!.parent.subscription_item_details.proration = true;
  invoice.id = "in_delayed";
  invoice.billing_reason = "subscription_cycle";
  line.pricing.price_details = { price: "price_plus", product: "prod_plus" };
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(30);
  await wallet.consume(id, time.operationId(), 5);
  expect((await send("invoice.paid", proration)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(60);
});

test("trials, zero charges, prorations and unrelated items never fund a cycle", async () => {
  const { id, wallet, send, sub, invoice, line, plan } = await fixture();
  sub.status = "trialing";
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(0);
  sub.status = "active";
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  expect((await send("invoice.paid", { ...invoice, amount_paid: 0 })).status).toBe(200);
  line.discount_amounts = [{ amount: line.amount }];
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  line.discount_amounts = [];
  line.parent.subscription_item_details.proration = true;
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  line.parent.subscription_item_details.proration = false;
  line.pricing.price_details.product = "prod_unrelated";
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
});

test("scheduled cancellation caps access and same-cycle recovery restores only unspent credits", async () => {
  const { id, wallet, send, sub, invoice, plan, item, time } = await fixture();
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  sub.cancel_at = item.current_period_end - 500;
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).periodExpiresAt).toEqual(new Date(sub.cancel_at * 1000));
  await wallet.consume(id, time.operationId(), 15);
  sub.status = "paused";
  expect((await send("customer.subscription.paused", sub)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
  sub.status = "active";
  expect((await send("customer.subscription.resumed", sub)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(45);
  sub.status = "unpaid";
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  expect((await send("invoice.payment_failed", { ...invoice, status: "open", amount_paid: 0 })).status).toBe(
    200,
  );
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
});

test("a delayed pack on the previous price retries missing ownership and counts the quantity once", async () => {
  const { id, wallet, send, sub, pack, link } = await fixture();
  pack.price.id = "price_pack_previous";
  const session = {
    object: "checkout.session",
    customer: sub.customer,
    id: "cs_1",
    mode: "payment",
    payment_status: "unpaid",
    amount_total: 200,
    metadata: { credits: 100000 },
  };
  expect((await send("checkout.session.completed", session)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  session.payment_status = "paid";
  await link(null);
  expect((await send("checkout.session.async_payment_succeeded", session)).status).toBe(503);
  await link(sub.customer);
  expect((await send("checkout.session.async_payment_succeeded", session)).status).toBe(200);
  expect((await send("checkout.session.completed", session)).status).toBe(200);
  pack.price.product = "prod_ignored";
  session.id = "cs_2";
  expect((await send("checkout.session.completed", session)).status).toBe(200);
  expect((await wallet.balance(id)).permanentCredits).toBe(20);
  expect(await wallet.packStats(id, { days: 30 })).toEqual({ packs: 2, credits: 20 });
});

test("a missing customer link retries and an invoice never overrides the stored subscription", async () => {
  const { id, wallet, sub, send, invoice, plan, link, time } = await fixture();
  await link(null);
  expect((await send("invoice.paid", invoice)).status).toBe(503);
  await link(sub.customer);
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  await wallet.consume(id, time.operationId(), 15);
  expect((await send("invoice.payment_failed", invoice)).status).toBe(200);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(45);
});

test("Stripe ignores unrelated refunds and preserves refunds that precede credit payments", async () => {
  const { send, invoice, line, pack, stripeClient, adapter, charges, wallet, id, sub } = await fixture();
  Object.assign(stripeClient.invoices, { retrieve: async () => invoice });
  const refund = async (charge: { id: string }) =>
    expect((await send("charge.refunded", charge)).status).toBe(200);
  pack.price.product = "unrelated";
  await refund(charges.ch_pack);
  for (const product of ["unrelated", "another_unmapped_product"]) {
    line.pricing.price_details.product = product;
    await refund(charges.ch_sub);
  }
  expect(await adapter.count({ model: "billingPayments" })).toBe(0);

  pack.price.product = "prod_pack";
  line.pricing.price_details.product = "prod_pro";
  await refund(charges.ch_pack);
  await refund(charges.ch_sub);
  expect(await adapter.count({ model: "billingPayments" })).toBe(2);
  await send("customer.subscription.created", sub);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  const session = {
    id: "cs_1",
    mode: "payment",
    customer: sub.customer,
    payment_status: "paid",
    amount_total: 200,
  };
  expect((await send("checkout.session.completed", session)).status).toBe(200);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 15 });
  expect(await adapter.count({ model: "billingPayments" })).toBe(2);
});

test("Stripe refunds target the original invoice or pack even after a price change", async () => {
  const { send, invoice, id, wallet, sub, plan, time, charges, pack } = await fixture(10);
  const charge = charges.ch_sub;
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 20);
  expect((await send("charge.refunded", charge)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).periodCredits).toBe(-20);
  sub.status = "canceled";
  expect((await send("customer.subscription.deleted", sub)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).periodCredits).toBe(0);
  const session = {
    object: "checkout.session",
    customer: sub.customer,
    id: "cs_1",
    mode: "payment",
    payment_status: "paid",
    amount_total: 200,
  };
  await send("checkout.session.completed", session);
  pack.price.product = "retired";
  const partial = structuredClone(charges.ch_pack);
  expect((await send("charge.refunded", partial)).status).toBe(200);
  await send("charge.refunded", partial);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 15 });
  time.advance(1000);
  charges.ch_pack.amount_refunded = 200;
  await send("charge.refunded", charges.ch_pack);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 0 });
  charges.ch_pack.amount_refunded = 50;
  const failed = { id: "re_2", charge: "ch_pack", status: "failed", amount: 150 };
  expect((await send("refund.failed", failed)).status).toBe(200);
  expect((await send("refund.updated", failed)).status).toBe(200);
  expect(await wallet.balance(id)).toMatchObject({ periodCredits: 0, permanentCredits: 15 });
});

test("invoice before activation is remembered, including across a stale delivery", async () => {
  const { id, wallet, sub, invoice, send, plan, reads, time } = await fixture();
  sub.status = "incomplete";
  expect((await send("invoice.paid", invoice)).status).toBe(503);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
  expect((await send("customer.subscription.created", { ...sub, status: "incomplete" })).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  sub.status = "active";
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  const firstReads = await Promise.all(Array.from({ length: 10 }, () => wallet.balance(id)));
  for (const balance of firstReads) expect(balance.available).toBe(60);
  await wallet.consume(id, time.operationId(), 15);
  const old = structuredClone(invoice);
  old.id = "in_previous";
  old.lines.data[0]!.period.start -= 2000;
  expect((await send("invoice.paid", old)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(45);
  expect(reads()).toBe(5);
});

test("JWTs and subscription reads stay local even after expiry", async () => {
  const { sub, wallet, send, invoice, id, time, readPlan, token, reads, plugin } = await fixture();
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 10);
  expect((await readPlan()).plan).toBe("pro");
  expect((await token())?.plan).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(50);
  expect(reads()).toBe(1);
  time.advance(2_000_000);
  sub.status = "canceled";
  expect(await token()).toMatchObject({ plan: "free", planExpiresAt: null });
  expect(await readPlan()).toMatchObject({ plan: "free", planExpiresAt: null });
  expect(reads()).toBe(1);
  expect(await wallet.balance(id)).toMatchObject({ available: 0, periodExpiresAt: null });
  expect(reads()).toBe(1);
  await plugin.refresh(id);
  expect(reads()).toBe(2);
});

test("concurrent subscription reads cannot let a slower response overwrite newer state", async () => {
  const { id, wallet, sub, invoice, send, plan, stripeClient } = await fixture();
  await send("invoice.paid", invoice);
  const old = structuredClone(sub);
  let first = true;
  Object.assign(stripeClient.subscriptions, {
    list: async () => {
      if (!first) return { data: [], has_more: false };
      first = false;
      expect((await send("customer.subscription.deleted", { ...sub, status: "canceled" })).status).toBe(200);
      return { data: [old], has_more: false };
    },
  });
  expect((await send("customer.subscription.updated", old)).status).toBe(503);
  expect((await send("customer.subscription.updated", old)).status).toBe(200);
  expect(await plan()).toBe("free");
  expect((await wallet.balance(id)).available).toBe(0);
});

test("unknown products and conflicting active subscriptions never replace valid access", async () => {
  const { sub, item, subscriptions, invoice, send, plan, wallet, id, adapter } = await fixture();
  await send("invoice.paid", invoice);
  subscriptions.unshift({ ...sub, id: "sub_2" });
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  expect(
    await adapter.findOne({ model: "billingAccounts", where: [{ field: "userId", value: id }] }),
  ).toMatchObject({
    subscriptionId: sub.id,
    subscriptionConflict: "web",
  });
  subscriptions.shift();
  item.price.recurring.interval = "year";
  expect((await send("customer.subscription.updated", sub)).status).toBe(503);
  item.price.recurring.interval = "month";
  item.price.product = "prod_unknown";
  expect((await send("customer.subscription.updated", sub)).status).toBe(503);
  expect(await plan()).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(60);
});

test("Stripe checkout and portal use the signed-in customer and server catalog", async () => {
  const { stripeClient, id, send, sub, plan, request, headers, link, subscriptions } = await fixture();
  const customer = sub.customer;
  subscriptions.length = 0;
  await link(null);
  const customers: unknown[] = [],
    checkouts: unknown[] = [],
    portals: unknown[] = [];
  Object.assign(stripeClient.customers, {
    create: async (args: unknown, options: unknown) => {
      customers.push({ args, options });
      return { id: customer, livemode: false };
    },
  });
  Object.assign(stripeClient.checkout.sessions, {
    create: async (args: unknown) => {
      checkouts.push(args);
      return { id: "cs_1", url: "https://checkout.stripe.test/pay", livemode: false };
    },
    expire: async (id: string) => ({ id, status: "expired" }),
    retrieve: async (id: string) => ({
      id,
      status: "open",
      mode: "subscription",
      livemode: false,
      url: "https://checkout.stripe.test/pay",
      line_items: { data: [{ price: { id: "price_pro_15" } }] },
    }),
  });
  Object.assign(stripeClient.billingPortal.sessions, {
    create: async (args: unknown) => {
      portals.push(args);
      return { url: "https://billing.stripe.test/portal", livemode: false };
    },
  });
  const checkout = (body: unknown) => request("/stripe/checkout", body, headers);
  const portal = () => request("/stripe/portal", {}, headers);
  expect((await request("/stripe/checkout", { pack: "small" })).status).toBe(401);
  expect((await request("/stripe/portal", {})).status).toBe(401);
  expect((await portal()).status).toBe(404);
  for (const body of [
    { plan: "pro", interval: "week" },
    { plan: "free", interval: "month" },
    { pack: "small", quantity: 0 },
    { pack: "large" },
    { pack: "small", customer: "cus_other" },
    { price: "price_pro_15", returnUrl: "https://another.example.org" },
  ])
    expect((await checkout(body)).status).toBe(400);
  expect(customers).toHaveLength(0);
  expect(await (await checkout({ subscription: "pro" })).json()).toEqual({
    url: "https://checkout.stripe.test/pay",
  });
  expect((await checkout({ subscription: "pro" })).status).toBe(200);
  expect((await checkout({ subscription: "basic" })).status).toBe(409);
  subscriptions.push(sub);
  expect((await checkout({ subscription: "plus" })).status).toBe(409);
  expect((await checkout({ pack: "small", quantity: 2 })).status).toBe(200);
  expect(customers).toEqual([
    {
      args: { email: "customer@example.org", metadata: { userId: id } },
      options: { idempotencyKey: "betterlens-customer:" + id },
    },
  ]);
  const base = { customer, success_url: returnUrl, cancel_url: returnUrl };
  expect(checkouts).toEqual([
    {
      ...base,
      cancel_url: expect.stringMatching(/^https:\/\/app\.example\.org\/billing\?cancelCheckout=[a-f0-9-]+$/),
      mode: "subscription",
      line_items: [{ price: "price_pro_15", quantity: 1 }],
    },
    { ...base, mode: "payment", line_items: [{ price: "price_pack", quantity: 2 }] },
  ]);
  expect(await (await portal()).json()).toEqual({ url: "https://billing.stripe.test/portal" });
  expect(portals).toEqual([{ customer, return_url: returnUrl }]);
  expect(await plan()).toBe("free");
  expect((await send("customer.subscription.created", sub)).status).toBe(200);
  expect(await plan()).toBe("pro");
});

test("Stripe customer links are unique, nullable and server owned", async () => {
  const { adapter, user, sub, request } = await fixture();
  const other = await user("other@example.org");
  await user("another@example.org");
  await expect(
    adapter.create({
      model: "billingAccounts",
      data: { userId: other.id, stripeCustomerId: sub.customer },
    }),
  ).rejects.toThrow();
  const signup = await request("/sign-up/email", {
    email: "q@example.org",
    name: "Q",
    password: "local-only",
    stripeCustomerId: "cus_self",
  });
  expect(signup.status).toBe(200);
  expect((await signup.json()).user).not.toHaveProperty("stripeCustomerId");
  expect(
    await adapter.findOne({
      model: "billingAccounts",
      where: [{ field: "stripeCustomerId", value: "cus_self" }],
    }),
  ).toBeNull();
});

test("Stripe subscriptions without a wallet refresh access and retry failed provider reads", async () => {
  const config = {
    subscriptions: { pro: { credits: 0, stripe: { product: "prod_p1", price: "p1" } } },
  };
  const client = new Stripe("sk_test_mock", {
    host: "127.0.0.1",
    port: 1,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  const webhookSecret = "whsec_local_test_only";
  const billing = createBilling({
    catalog: config,
    providers: { stripe: { client, webhookSecret, livemode: false, returnUrl } },
  });
  const { user, request, adapter } = await setup([billing]);
  const { id } = await user();
  const where = [{ field: "userId", value: id }];
  await adapter.create({ model: "billingAccounts", data: { userId: id, stripeCustomerId: "cus_1" } });
  const sub = {
    id: "sub_1",
    customer: "cus_1",
    livemode: false,
    status: "active",
    items: {
      data: [
        {
          price: { id: "p1", product: "prod_p1", recurring: { interval: "month", interval_count: 1 } },
          current_period_start: Math.floor(Date.now() / 1000),
          current_period_end: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
    },
  };
  const send = async (type: string) => {
    const body = { id: "evt_1", type, livemode: false, data: { object: sub } };
    const signature = await client.webhooks.generateTestHeaderStringAsync({
      payload: JSON.stringify(body),
      secret: webhookSecret,
    });
    return request("/stripe/webhook", body, { "stripe-signature": signature });
  };
  Object.assign(client.subscriptions, { list: async () => ({ data: [sub], has_more: false }) });
  expect((await send("customer.subscription.created")).status).toBe(200);
  expect(await adapter.findOne({ model: "billingPeriods", where })).toMatchObject({ plan: "pro" });
  Object.assign(client.subscriptions, {
    list: async () => {
      throw new Error("offline");
    },
  });
  expect((await send("customer.subscription.deleted")).status).toBe(503);
  expect((await send("invoice.paid")).status).toBe(200);
  Object.assign(client.subscriptions, { list: async () => ({ data: [], has_more: false }) });
  expect((await send("customer.subscription.deleted")).status).toBe(200);
  expect(await adapter.findOne({ model: "billingPeriods", where })).toMatchObject({ enabled: false });
});

test("a Stripe pack-only catalog can check out repeatedly without plan fields or a five-minute lock", async () => {
  const client = new Stripe("sk_test_mock", {
    host: "127.0.0.1",
    port: 1,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  const payments = createBilling({
    catalog: { packs: { coins: { stripe: { product: "prod_top_up", price: "top_up" }, credits: 10 } } },
    providers: { stripe: { client, webhookSecret: "whsec_test", returnUrl, livemode: false } },
  });
  const { request } = await setup([payments]);
  const signup = await request("/sign-up/email", {
    email: "packs@example.org",
    name: "Test",
    password: "local-only",
  });
  const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  Object.assign(client.customers, { create: async () => ({ id: "cus_1", livemode: false }) });
  let calls = 0;
  Object.assign(client.checkout.sessions, {
    create: async (params: Stripe.Checkout.SessionCreateParams) => {
      expect(params.mode).toBe("payment");
      expect(params.line_items).toEqual([{ price: "top_up", quantity: 2 }]);
      return { id: "cs_" + ++calls, livemode: false, url: "https://example.test/checkout" };
    },
  });
  expect("checkoutId" in payments.schema.billingAccounts!.fields).toBe(false);
  expect("plan" in payments.schema.billingAccounts!.fields).toBe(false);
  expect("beginCheckout" in payments.endpoints).toBe(false);
  for (let i = 0; i < 2; i++)
    expect((await request("/stripe/checkout", { pack: "coins", quantity: 2 }, headers)).status).toBe(200);
  expect(calls).toBe(2);
});

test("an early Stripe invoice funds the next period at its start and only once", async () => {
  const { wallet, id, send, item, line, invoice, time, readPlan, adapter, reads } = await fixture();
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 25);
  item.current_period_start = item.current_period_end;
  item.current_period_end += 2000;
  line.period = { start: item.current_period_start, end: item.current_period_end };
  invoice.id = "in_next";
  await send("invoice.paid", invoice);
  expect((await wallet.balance(id)).available).toBe(35);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(line.period.start * 1000));
  expect(reads()).toBe(2);
  const rows = await adapter.findMany<{ status: string; payload: { objectId: string } }>({
    model: "billingWebhookEvents",
  });
  expect(rows.find((r) => r.payload.objectId === "in_next")).toMatchObject({
    status: "processed",
    provider: "stripe",
    userId: id,
    eventType: "invoice.paid",
    payload: { objectId: "in_next" },
  });
  time.advance(2_000_000);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(line.period.end * 1000));
  expect((await wallet.balance(id)).available).toBe(60);
  expect(reads()).toBe(2);
  await wallet.consume(id, time.operationId(), 10);
  await send("invoice.paid", invoice);
  expect((await wallet.balance(id)).available).toBe(50);
});

test("a paid future invoice survives a stale Stripe read at the renewal boundary", async () => {
  const { id, wallet, send, item, line, invoice, time, readPlan, reads, plugin } = await fixture();
  await send("invoice.paid", invoice);
  line.period = { start: item.current_period_end, end: item.current_period_end + 2000 };
  invoice.id = "in_next";
  await send("invoice.paid", invoice);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(line.period.start * 1000));
  time.advance(2_000_000);
  expect((await readPlan()).plan).toBe("pro");
  expect(reads()).toBe(2);
  await plugin.refresh(id);
  expect((await readPlan()).planExpiresAt).toEqual(new Date(line.period.end * 1000));
  item.current_period_start = line.period.start;
  item.current_period_end = line.period.end;
  await plugin.refresh(id);
  expect((await readPlan()).plan).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(60);
  expect(reads()).toBe(4);
});

test("Stripe plan change isolates usage, holds and refunds from its predecessor", async () => {
  const { id, wallet, send, sub, item, invoice, line, time, charges, adapter } = await fixture();
  const base = structuredClone(invoice);
  base.id = "in_base";
  base.lines.data[0]!.pricing.price_details = { price: "price_plus", product: "prod_plus" };
  item.price.product = "prod_plus";
  expect((await send("invoice.paid", base)).status).toBe(200);
  const hold = time.operationId();
  await wallet.reserve(id, hold, 5);
  await wallet.consume(id, time.operationId(), 25);
  time.advance(100000);
  item.price.product = "prod_pro";
  await send("customer.subscription.updated", sub);
  expect((await wallet.balance(id)).available).toBe(0);
  invoice.billing_reason = "subscription_update";
  line.parent.subscription_item_details.proration = true;
  line.period.start += 100;
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect(await wallet.balance(id)).toMatchObject({ available: 60, reservedCredits: 5 });
  expect((await wallet.release(id, hold)).available).toBe(60);
  const where = [{ field: "userId", value: id }];
  const periods = await adapter.findMany({
    model: "billingPeriods",
    where,
    sortBy: { field: "startsAt", direction: "asc" },
  });
  expect(periods).toMatchObject([
    { endsAt: new Date(line.period.start * 1000), quota: 30, creditsConsumed: 25, requestCount: 1 },
    { startsAt: new Date(line.period.start * 1000), quota: 60, creditsConsumed: 0, requestCount: 0 },
  ]);
  const receipts = await adapter.findMany({ model: "billingPayments", where });
  expect(receipts).toHaveLength(2);
  await send("charge.refunded", charges.ch_sub);
  await send("charge.refunded", charges.ch_sub);
  expect((await wallet.balance(id)).available).toBe(0);

  time.advance(2_000_000);
  item.current_period_start = item.current_period_end;
  item.current_period_end += 2000;
  line.period = { start: item.current_period_start, end: item.current_period_end };
  line.parent.subscription_item_details.proration = false;
  expect(
    (await send("invoice.paid", { ...invoice, id: "in_next", billing_reason: "subscription_cycle" })).status,
  ).toBe(200);
  charges.ch_sub.amount_refunded = 0;
  await send("refund.failed", { id: "re_sub", charge: "ch_sub", status: "failed" });
  expect((await wallet.balance(id)).available).toBe(60);
});

test("a paid plan change before the base payment grants the new quota exactly once", async () => {
  const { id, wallet, send, invoice, line } = await fixture();
  const base = structuredClone(invoice);
  base.id = "in_base";
  base.lines.data[0]!.pricing.price_details = { price: "price_plus", product: "prod_plus" };
  invoice.billing_reason = "subscription_update";
  line.parent.subscription_item_details.proration = true;
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(60);
  await send("invoice.paid", base);
  expect((await wallet.balance(id)).available).toBe(60);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(60);
});

test("an invoice missing from the subscriber lookup retries until the subscription is visible", async () => {
  const { send, invoice, subscriptions, id, wallet, sub } = await fixture();
  subscriptions.length = 0;
  expect((await send("invoice.paid", invoice)).status).toBe(503);
  expect((await send("invoice.paid", invoice)).status).toBe(503);
  expect((await wallet.balance(id)).available).toBe(0);
  subscriptions.push(sub);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(60);
});

/* Regression cases from the renewal audit */
for (const shorter of [false, true]) {
  test("Stripe retains a competing payment until handoff, shorter replacement = " + shorter, async () => {
    const { invoice, send, subscriptions, sub, wallet, id, time, readPlan } = await fixture();
    expect((await send("invoice.paid", invoice)).status).toBe(200);
    const other = structuredClone(sub);
    other.id = "sub_b";
    const item = other.items.data[0]!;
    item.id = "si_b";
    item.subscription = other.id;
    item.price.product = "prod_plus";
    item.current_period_start += 30;
    item.current_period_end += shorter ? -30 : 30;
    time.advance(30000);
    subscriptions.push(other);
    invoice.id = "in_b";
    invoice.parent.subscription_details.subscription = other.id;
    const line = invoice.lines.data[0]!;
    Object.assign(line.parent.subscription_item_details, {
      subscription: other.id,
      subscription_item: item.id,
    });
    line.period = { start: item.current_period_start, end: item.current_period_end };
    line.pricing.price_details = { product: "prod_plus", price: "price_plus" };
    if (!shorter) {
      expect((await send("invoice.paid", invoice)).status).toBe(200);
      expect((await wallet.balance(id)).available).toBe(60);
    }
    sub.status = "canceled";
    expect((await send("customer.subscription.deleted", sub)).status).toBe(200);
    if (shorter) expect((await send("invoice.paid", invoice)).status).toBe(200);
    expect((await readPlan()).plan).toBe("plus");
    expect((await wallet.balance(id)).available).toBe(30);
  });
}

test("a paid change from an access-only plan and a repurchase each grant the new quota once", async () => {
  const { item, sub, line, invoice, send, wallet, time, id, charges } = await fixture();
  item.price.product = line.pricing.price_details.product = "prod_basic";
  invoice.id = "in_basic";
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(0);
  invoice.billing_reason = "subscription_update";
  line.parent.subscription_item_details.proration = true;
  for (const reference of ["in_first", "in_again"]) {
    time.advance(30000);
    invoice.id = reference;
    line.period.start += 30;
    item.price.product = line.pricing.price_details.product = "prod_pro";
    expect((await send("customer.subscription.updated", sub)).status).toBe(200);
    expect((await send("invoice.paid", invoice)).status).toBe(200);
    await wallet.consume(id, time.operationId(), 10);
    expect((await send("invoice.paid", invoice)).status).toBe(200);
    expect((await wallet.balance(id)).available).toBe(50);
    if (reference === "in_first") {
      expect((await send("charge.refunded", charges.ch_sub)).status).toBe(200);
      item.price.product = "prod_basic";
      await send("customer.subscription.updated", sub);
    }
  }
});

test("future Stripe periods arriving out of order preserve the current balance", async () => {
  const { invoice, item, line, wallet, time, send, sub, id, reads, readPlan } = await fixture();
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 20);
  const next = item.current_period_end;
  item.current_period_start = next;
  item.current_period_end += 2000;
  await send("customer.subscription.updated", sub);
  expect((await wallet.balance(id)).available).toBe(40);
  for (const offset of [2, 0, 1]) {
    const start = next + offset * 2000;
    invoice.id = "in_" + offset;
    line.period = { start, end: start + 2000 };
    expect((await send("invoice.paid", invoice)).status).toBe(200);
  }
  expect((await wallet.balance(id)).available).toBe(40);
  for (const offset of [1, 2, 3]) {
    time.advance(2000000);
    expect((await readPlan()).planExpiresAt).toEqual(new Date((next + offset * 2000) * 1000));
    expect((await wallet.balance(id)).available).toBe(60);
    await wallet.consume(id, time.operationId(), 10);
  }
  expect(reads()).toBe(5);
});

test("a same-plan price adjustment does not replenish the allowance", async () => {
  const { invoice, line, wallet, id, time, send } = await fixture();
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 15);
  invoice.id = "in_price";
  invoice.billing_reason = "subscription_update";
  line.parent.subscription_item_details.proration = true;
  time.advance(30000);
  line.period.start += 30;
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(45);
});

test("a paid downgrade takes effect at the next boundary without another provider read", async () => {
  const { invoice, item, line, send, readPlan, wallet, id, time, reads } = await fixture();
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 20);
  const start = item.current_period_end;
  invoice.id = "in_downgrade";
  line.pricing.price_details.product = "prod_plus";
  line.period = { start, end: start + 2000 };
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await readPlan()).plan).toBe("pro");
  expect((await wallet.balance(id)).available).toBe(40);
  time.advance(2_000_000);
  expect((await readPlan()).plan).toBe("plus");
  expect((await wallet.balance(id)).available).toBe(30);
  expect(reads()).toBe(2);
});

for (const reversed of [false, true]) {
  test("a future Stripe refund leaves the current quota intact, reversed = " + reversed, async () => {
    const { invoice, item, line, send, plan, wallet, id, time, charges } = await fixture();
    await send("invoice.paid", { ...invoice, id: "in_current" });
    await wallet.consume(id, time.operationId(), 15);
    const start = item.current_period_end;
    line.period = { start, end: start + 2000 };
    expect((await send("invoice.paid", invoice)).status).toBe(200);
    expect((await send("charge.refunded", charges.ch_sub)).status).toBe(200);
    expect((await send("invoice.paid", invoice)).status).toBe(200);
    if (reversed) {
      charges.ch_sub.amount_refunded = 0;
      expect((await send("refund.failed", { id: "re_sub", charge: "ch_sub" })).status).toBe(200);
    }
    expect((await wallet.balance(id)).available).toBe(45);
    time.advance(2_000_000);
    expect(await plan()).toBe(reversed ? "pro" : "free");
    expect((await wallet.balance(id)).available).toBe(reversed ? 60 : 0);
  });
}

test("an overlapping Stripe invoice is retained and retried until its dates are confirmed", async () => {
  const { invoice, item, line, send, sub, wallet, id, time, adapter } = await fixture();
  await send("invoice.paid", invoice);
  await wallet.consume(id, time.operationId(), 15);
  const start = item.current_period_end - 30;
  invoice.id = "in_overlap";
  line.period = { start, end: start + 2000 };
  expect((await send("invoice.paid", invoice)).status).toBe(503);
  expect(await adapter.count({ model: "billingPayments" })).toBe(2);
  expect((await wallet.balance(id)).available).toBe(45);
  item.current_period_start = start;
  item.current_period_end = line.period.end;
  expect((await send("customer.subscription.updated", sub)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(45);
  time.advance(1_970_000);
  expect((await wallet.balance(id)).available).toBe(60);
  await wallet.consume(id, time.operationId(), 5);
  expect((await send("invoice.paid", invoice)).status).toBe(200);
  expect((await wallet.balance(id)).available).toBe(55);
});

/* Period boundaries, retries and payment ordering */
type Fixture = Awaited<ReturnType<typeof fixture>>;
const available = async (f: Fixture) => (await f.wallet.balance(f.id)).available;
const reads = async (f: Fixture) => [(await f.readPlan()).plan, await available(f)];
async function paid(f: Fixture) {
  expect((await f.send("invoice.paid", f.invoice)).status).toBe(200);
}
function change(f: Fixture, target = "pro", seconds = 30) {
  f.time.advance(seconds * 1000);
  f.invoice.id = "in_change";
  f.invoice.billing_reason = "subscription_update";
  f.line.parent.subscription_item_details.proration = true;
  f.line.period.start += seconds;
  f.item.price.product = f.line.pricing.price_details.product = "prod_" + target;
  f.item.price.id = f.line.pricing.price_details.price = "price_" + target;
}
function next(f: Fixture) {
  f.invoice.id = "in_next";
  f.invoice.billing_reason = "subscription_cycle";
  f.line.period = { start: f.item.current_period_end, end: f.item.current_period_end + 2000 };
}
for (const update of [false, true])
  test("equal quota " + update, async () => {
    const f = await fixture();
    await paid(f);
    await f.wallet.consume(f.id, f.time.operationId(), 60);
    change(f, "equal");
    if (update) await f.send("customer.subscription.updated", f.sub);
    const status = (await f.send("invoice.paid", f.invoice)).status;

    expect([status, ...(await reads(f))]).toEqual([200, "equal", 60]);
  });
for (const state of ["past_due", "paused"])
  test("upgrade then " + state, async () => {
    const f = await fixture();
    f.item.price.product = f.line.pricing.price_details.product = "prod_plus";
    f.item.price.id = f.line.pricing.price_details.price = "price_plus";
    await paid(f);
    await f.wallet.consume(f.id, f.time.operationId(), 30);
    change(f);
    await f.send("customer.subscription.updated", f.sub);
    await paid(f);
    await f.wallet.consume(f.id, f.time.operationId(), 10);
    const initial = await reads(f);
    f.sub.status = state;
    await f.send("customer.subscription.updated", f.sub);
    const inactive = await reads(f);
    f.sub.status = "active";
    await f.send("customer.subscription.updated", f.sub);

    expect([initial, inactive, await reads(f)]).toEqual([
      ["pro", 50],
      ["free", 0],
      ["pro", 50],
    ]);
  });
for (const confirmed of [false, true])
  test("effective cancellation, future cycle, paid = " + confirmed, async () => {
    const f = await fixture();
    await paid(f);
    next(f);
    if (confirmed) await paid(f);
    else {
      f.item.current_period_start = f.line.period.start;
      f.item.current_period_end = f.line.period.end;
      await f.send("customer.subscription.updated", f.sub);
    }
    f.sub.status = "canceled";
    expect((await f.send("customer.subscription.deleted", f.sub)).status).toBe(200);
    const after = await reads(f);
    f.time.advance(2_000_000);

    expect([after, await reads(f)]).toEqual([
      ["free", 0],
      ["free", 0],
    ]);
  });
for (const when of ["before", "after"])
  test("refund reversal " + when + " boundary", async () => {
    const f = await fixture();
    await f.send("invoice.paid", { ...f.invoice, id: "in_present" });
    next(f);
    f.invoice.id = "in_first";
    await paid(f);
    await f.send("charge.refunded", f.charges.ch_sub);
    if (when === "after") f.time.advance(2_000_000);
    f.charges.ch_sub.amount_refunded = 0;
    const status = (await f.send("refund.failed", { id: "re_sub", charge: "ch_sub" })).status;
    if (when === "before") f.time.advance(2_000_000);

    expect([status, ...(await reads(f))]).toEqual([200, "pro", 60]);
  });
test("old invoice replay after upgrade", async () => {
  const f = await fixture();
  f.item.price.product = f.line.pricing.price_details.product = "prod_plus";
  const base = structuredClone(f.invoice);
  await paid(f);
  change(f);
  await paid(f);
  await f.wallet.consume(f.id, f.time.operationId(), 10);
  await f.send("invoice.paid", base);
  await f.plugin.refresh(f.id);
  expect(await reads(f)).toEqual(["pro", 50]);
});
test("same paid invoice in parallel", async () => {
  const f = await fixture();
  const responses = await Promise.all([f.send("invoice.paid", f.invoice), f.send("invoice.paid", f.invoice)]);
  for (const r of responses)
    if (r.status === 503) await paid(f);
    else expect(r.status).toBe(200);

  expect(await reads(f)).toEqual(["pro", 60]);
});
test("downgrade next cycle + restore + old invoice replay", async () => {
  const f = await fixture();
  await paid(f);
  await f.wallet.consume(f.id, f.time.operationId(), 20);
  const old = structuredClone(f.invoice);
  next(f);
  f.line.pricing.price_details.product = "prod_plus";
  await paid(f);
  await f.plugin.refresh(f.id);
  const before = await reads(f);
  f.time.advance(2_000_000);
  const after = await reads(f);
  await f.send("invoice.paid", old);

  expect([before, after, await reads(f)]).toEqual([
    ["pro", 40],
    ["plus", 30],
    ["plus", 30],
  ]);
});
test("future refund before the invoice, then reversal within previous cycle", async () => {
  const f = await fixture();
  await f.send("invoice.paid", { ...f.invoice, id: "in_present" });
  next(f);
  f.invoice.id = "in_first";
  Object.assign(f.stripeClient.invoices, { retrieve: async () => f.invoice });
  expect((await f.send("charge.refunded", f.charges.ch_sub)).status).toBe(200);
  await paid(f);
  f.charges.ch_sub.amount_refunded = 0;
  const status = (await f.send("refund.failed", { id: "re_sub", charge: "ch_sub" })).status;
  f.time.advance(2_000_000);

  expect([status, ...(await reads(f))]).toEqual([200, "pro", 60]);
});
test("a balance read racing one atomic debit cannot mix two ledger states", async () => {
  const f = await fixture();
  await paid(f);
  await f.wallet.purchase(f.id, "pack", 40);
  const before = await available(f);
  let ran = false;
  const find = f.adapter.findOne.bind(f.adapter);
  const model = "billingAccounts";
  f.adapter.findOne = async <T>(q: Parameters<typeof find>[0]) => {
    const row = await find<T>(q);
    if (q.model === model && !ran) {
      ran = true;
      await f.wallet.consume(f.id, f.time.operationId(), 70);
    }
    return row;
  };
  const during = await available(f);
  f.adapter.findOne = find;
  const after = await available(f);
  expect(ran).toBe(true);

  expect([before, [before, after].includes(during), after]).toEqual([100, true, 30]);
});
test("settlement while suspended updates counters on return", async () => {
  const f = await fixture();
  await paid(f);
  const h = f.time.operationId();
  await f.wallet.reserve(f.id, h, 20);
  f.sub.status = "past_due";
  await f.send("customer.subscription.updated", f.sub);
  await f.wallet.settle(f.id, h, 12);
  f.sub.status = "active";
  await f.send("customer.subscription.updated", f.sub);
  const model = "billingPeriods";
  const row = await f.adapter.findOne<{ creditsConsumed: number; requestCount: number }>({
    model,
    where: [{ field: "userId", value: f.id }],
  });

  expect([await available(f), row?.creditsConsumed, row?.requestCount]).toEqual([48, 12, 1]);
});
test("exhausted lower plan gets full paid quota with no second grant on replay", async () => {
  const f = await fixture();
  f.item.price.product = f.line.pricing.price_details.product = "prod_plus";
  f.item.price.id = f.line.pricing.price_details.price = "price_plus";
  await paid(f);
  await f.wallet.consume(f.id, f.time.operationId(), 30);
  change(f);
  await f.send("customer.subscription.updated", f.sub);
  await paid(f);
  const first = await available(f);
  await f.wallet.consume(f.id, f.time.operationId(), 5);
  await paid(f);
  await f.plugin.refresh(f.id);

  expect([first, await available(f)]).toEqual([60, 55]);
});

for (const update of [false, true])
  test("immediate paid downgrade update first = " + update, async () => {
    const f = await fixture();
    await paid(f);
    await f.wallet.consume(f.id, f.time.operationId(), 20);
    change(f, "plus");
    if (update) expect((await f.send("customer.subscription.updated", f.sub)).status).toBe(200);
    await paid(f);
    const first = await reads(f);
    await f.wallet.consume(f.id, f.time.operationId(), 5);
    await f.plugin.refresh(f.id);
    await paid(f);
    expect([first, await reads(f)]).toEqual([
      ["plus", 30],
      ["plus", 25],
    ]);
  });

test("a refund reversal cannot revive a canceled subscription", async () => {
  const f = await fixture();
  await f.send("invoice.paid", { ...f.invoice, id: "in_present" });
  next(f);
  f.invoice.id = "in_first";
  await paid(f);
  await f.send("charge.refunded", f.charges.ch_sub);
  f.sub.status = "canceled";
  await f.send("customer.subscription.deleted", f.sub);
  f.charges.ch_sub.amount_refunded = 0;
  await f.send("refund.failed", { id: "re_sub", charge: "ch_sub" });
  f.time.advance(2_000_000);
  expect(await reads(f)).toEqual(["free", 0]);
});

test("an early invoice for the retired Stripe subscription cannot cut the new subscription", async () => {
  const f = await fixture();
  await paid(f);
  next(f);
  await paid(f);
  f.sub.status = "canceled";
  const other = structuredClone(f.sub);
  other.id = "sub_b";
  other.status = "active";
  const item = other.items.data[0]!;
  item.subscription = other.id;
  item.id = "si_b";
  item.current_period_end += 1000;
  item.price.product = "prod_plus";
  f.subscriptions.push(other);
  await f.send("customer.subscription.deleted", f.sub);
  f.time.advance(2_000_000);
  expect(await reads(f)).toEqual(["plus", 0]);
});

test("payment, replay and unsupported delivery have distinguishable audit outcomes", async () => {
  const f = await fixture();
  await paid(f);
  await paid(f);
  await f.send("customer.created", { id: "cus_123" });
  const rows = await f.adapter.findMany<{ status: string; payload: { reason?: string } }>({
    model: "billingWebhookEvents",
  });
  expect(rows.map((r) => r.payload.reason ?? r.status).sort()).toEqual([
    "duplicate_payment",
    "processed",
    "unsupported_event",
  ]);
});

/* Same verified, adjacent terms in every delivery order. */
for (const order of ["123", "132", "213", "231", "312", "321"]) {
  test("Stripe dates remain authoritative with the latest cycle visible, order " + order, async () => {
    const f = await fixture();
    await paid(f);
    await f.wallet.consume(f.id, f.time.operationId(), 15);
    const start = f.item.current_period_start;
    f.item.current_period_start = start + 6000;
    f.item.current_period_end = start + 8000;
    for (const index of order + order) {
      f.invoice.id = "in_cycle_" + index;
      const t = start + Number(index) * 2000;
      f.line.period = { start: t, end: t + 2000 };
      await paid(f);
    }
    const calls = f.reads();
    for (const [i, remaining] of [45, 60, 60, 60, 0].entries()) {
      if (i) f.time.advance(1);
      expect(await available(f)).toBe(remaining);
      if (remaining) {
        await f.wallet.consume(f.id, f.time.operationId(), 1);
        f.time.advance((start + (i + 1) * 2000) * 1000 - +f.time.now() - 1);
        expect(await available(f)).toBe(remaining - 1);
      }
    }
    expect(f.reads()).toBe(calls);
  });
}

test("reversing a refund changes the balance without bypassing a Stripe pause", async () => {
  const f = await fixture();
  await paid(f);
  await f.wallet.consume(f.id, f.time.operationId(), 15);
  f.sub.status = "paused";
  await f.send("customer.subscription.paused", f.sub);
  await f.send("charge.refunded", f.charges.ch_sub);
  f.charges.ch_sub.amount_refunded = 0;
  await f.send("refund.failed", { id: "re_sub", charge: "ch_sub" });
  expect(await reads(f)).toEqual(["free", 0]);
  f.sub.status = "active";
  await f.send("customer.subscription.resumed", f.sub);
  expect(await reads(f)).toEqual(["pro", 45]);
});
