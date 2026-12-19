import { generateKeyPairSync } from "node:crypto";
import { expect, test, setSystemTime } from "bun:test";
import Stripe from "stripe";
import { billing, verifyLicense } from "../src/index.js";
import { setup } from "../../../tests/helpers.js";

function keys() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

const { privateKey, publicKey } = keys();
const product = "desktop-app";
const secret = "whsec_local_test";

async function fixture(signed = false) {
  const client = new Stripe("sk_test_mock", {
    host: "127.0.0.1",
    port: 1,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  const payments = billing({
    catalog: { licenses: { pro: { stripe: { product: "prod_year", price: "year" } } } },
    providers: {
      stripe: { client, live: false, returnUrl: "https://example.test/license", webhookSecret: secret },
    },
    licenses: signed ? { product, privateKey } : undefined,
  });
  const { request, user, adapter } = await setup([payments]);
  const signup = await request("/sign-up/email", {
    name: "Test",
    email: "one@example.org",
    password: "local-only",
  });
  const headers = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  const id = (await signup.json()).user.id as string;
  const customer = "cus_one";
  const sessions: { id: string; url: string; status: string; cancel: string }[] = [];
  const item = { price: { id: "year", product: "prod_year" }, quantity: 1 };
  Object.assign(client.customers, { create: async () => ({ id: customer, livemode: false }) });
  Object.assign(client.checkout.sessions, {
    create: async (args: Stripe.Checkout.SessionCreateParams, opts: Stripe.RequestOptions) => {
      expect(args.mode).toBe("payment");
      expect(args.line_items).toEqual([{ price: "year", quantity: 1 }]);
      expect(opts.idempotencyKey).toBeTruthy();
      const session = {
        id: "cs_" + sessions.length,
        url: "https://checkout.test/" + sessions.length,
        status: "open",
        cancel: args.cancel_url!,
      };
      sessions.push(session);
      return { ...session, livemode: false };
    },
    retrieve: async (sid: string) => ({
      ...sessions.find((s) => s.id === sid),
      mode: "payment",
      livemode: false,
      line_items: { data: [item] },
    }),
    expire: async (sid: string) => {
      const session = sessions.find((s) => s.id === sid)!;
      if (session.status !== "open") throw new Error("Already paid");
      session.status = "expired";
      return session;
    },
    listLineItems: async () => ({ data: [item], has_more: false }),
    list: async ({ payment_intent }: { payment_intent: string }) => ({
      data: [{ id: payment_intent, mode: "payment", customer }],
    }),
  });
  const charge = { customer, payment_intent: "cs_0", amount: 9900, amount_refunded: 9900 };
  Object.assign(client.charges, { retrieve: async () => charge });
  const created = Math.floor(Date.now() / 1000) - 10;
  async function send(type: string, object: object, at = created) {
    const body = { id: "evt_" + crypto.randomUUID(), type, livemode: false, created: at, data: { object } };
    const signature = await client.webhooks.generateTestHeaderStringAsync({
      payload: JSON.stringify(body),
      secret,
    });
    return request("/stripe/webhook", body, { "stripe-signature": signature });
  }
  const paid = (index = 0, at = created) =>
    send(
      "checkout.session.completed",
      { id: "cs_" + index, mode: "payment", customer, payment_status: "paid", amount_total: 9900 },
      at,
    );
  const checkout = (renew?: string) => request("/stripe/checkout", { license: "pro", renew }, headers);
  return {
    payments,
    id,
    sessions,
    checkout,
    charge,
    paid,
    send,
    created,
    item,
    user,
    adapter,
    request,
    headers,
    client,
  };
}

test("licenses alone have no plan or wallet, require a session and issue a scoped signed certificate", async () => {
  const { payments, id, checkout, paid, user, request, headers } = await fixture(true);
  expect("billingWallets" in payments.schema).toBe(false);
  expect("plan" in payments.schema.billingAccounts!.fields).toBe(false);
  expect((await request("/licenses/certificate")).status).toBe(401);
  expect((await request("/licenses/certificate", undefined, headers)).status).toBe(404);
  expect((await request("/stripe/checkout", { license: "pro", quantity: 2 }, headers)).status).toBe(400);
  expect((await checkout()).status).toBe(200);
  expect(await payments.licenses.get(id)).toBeNull();
  expect((await paid()).status).toBe(200);
  const other = await user("two@example.org");
  expect(await payments.licenses.get(other.id)).toBeNull();
  const result = await request("/licenses/certificate", undefined, headers);
  expect(result.status).toBe(200);
  const { token } = await result.json();
  const expected = { product, userId: id, publicKey };
  const license = await payments.licenses.get(id);
  expect(await verifyLicense(token, expected)).toEqual(license!);
  expect(await (await request("/licenses/get", undefined, headers)).json()).toMatchObject({
    userId: id,
    license: "pro",
  });
  for (const bad of [{ product: "other" }, { userId: other.id }, { publicKey: keys().publicKey }])
    await expect(verifyLicense(token, { ...expected, ...bad })).rejects.toThrow();
  const [header, , signature] = token.split(".");
  await expect(verifyLicense(header + ".e30." + signature, expected)).rejects.toThrow();
});

test("parallel attempts share one license checkout and renewals target a specific expiry", async () => {
  const { payments, id, checkout, paid, sessions, created, request, headers } = await fixture();
  expect(payments.licenses).not.toHaveProperty("issue");
  const results = await Promise.all([checkout(), checkout()]);
  expect(results.map((r) => r.status)).toContain(200);
  expect(results.every((r) => [200, 409].includes(r.status))).toBe(true);
  expect(await (await checkout()).json()).toEqual({ url: sessions[0]!.url });
  expect(sessions).toHaveLength(1);
  sessions[0]!.status = "complete";
  expect((await checkout()).status).toBe(409);
  expect((await paid()).status).toBe(200);
  expect((await paid(0, created + 1)).status).toBe(200);
  const end = new Date(created * 1000);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  const renew = end.toISOString();
  expect((await payments.licenses.get(id))!.expiresAt).toEqual(end);
  expect((await checkout()).status).toBe(409);
  expect((await request("/licenses/certificate", undefined, headers)).status).toBe(404);
  expect((await checkout(renew)).status).toBe(200);
  expect((await paid(1, created + 2)).status).toBe(200);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  expect((await payments.licenses.get(id))!.expiresAt).toEqual(end);
  expect((await checkout(renew)).status).toBe(409);
  expect(sessions).toHaveLength(2);
});

test("a checkout retry recovers a paid license once, even after the lock expires", async () => {
  const { id, checkout, adapter, sessions, payments, paid, created } = await fixture();
  expect((await checkout()).status).toBe(200);
  await adapter.update({
    model: "billingAccounts",
    where: [{ field: "userId", value: id }],
    update: { checkoutExpiresAt: new Date(0) },
  });
  const charge = { status: "succeeded", amount_captured: 9900, created, refunded: false };
  Object.assign(sessions[0]!, {
    status: "complete",
    customer: "cus_one",
    payment_status: "paid",
    amount_total: 9900,
    payment_intent: { latest_charge: charge },
  });
  expect(await (await checkout()).json()).toMatchObject({ code: "LICENSE_CHANGED" });
  expect(sessions).toHaveLength(1);
  const end = new Date(created * 1000);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  expect((await payments.licenses.get(id))?.expiresAt).toEqual(end);
  expect((await paid(0, created + 3)).status).toBe(200);
  expect((await payments.licenses.get(id))?.expiresAt).toEqual(end);
  expect(await adapter.count({ model: "billingLicensePayments" })).toBe(1);
});

test("license recovery requires a confirmed matching payment and honors full refunds", async () => {
  const { id, checkout, sessions, payments, paid, created } = await fixture();
  await checkout();
  const first = sessions[0]!;
  Object.assign(first, { status: "complete", customer: "cus_one", payment_status: "unpaid" });
  expect((await checkout()).status).toBe(409);
  Object.assign(first, { payment_status: "paid", amount_total: 9900 });
  expect((await checkout()).status).toBe(503);
  Object.assign(first, {
    customer: "cus_other",
    payment_intent: {
      latest_charge: { status: "succeeded", amount_captured: 9900, created, refunded: true },
    },
  });
  expect((await checkout()).status).toBe(503);
  expect(sessions).toHaveLength(1);
  expect(await payments.licenses.get(id)).toBeNull();
  Object.assign(first, { customer: "cus_one" });
  expect((await checkout()).status).toBe(200);
  expect(sessions).toHaveLength(2);
  expect((await paid()).status).toBe(200);
  expect(await payments.licenses.get(id)).toBeNull();
});

test("an expired lock retires the old Stripe link and a stale cancellation cannot clear its replacement", async () => {
  const { id, checkout, adapter, sessions, request, headers, send } = await fixture();
  expect((await checkout()).status).toBe(200);
  await adapter.update({
    model: "billingAccounts",
    where: [{ field: "userId", value: id }],
    update: { checkoutExpiresAt: new Date(0) },
  });
  expect((await checkout()).status).toBe(200);
  expect(sessions[0]!.status).toBe("expired");
  const cancel = (index: number) =>
    request(
      "/billing/cancel-checkout",
      { id: new URL(sessions[index]!.cancel).searchParams.get("cancelCheckout") },
      headers,
    );
  await cancel(0);
  await send("checkout.session.expired", { id: "cs_0", mode: "payment" });
  expect(await (await checkout()).json()).toEqual({ url: sessions[1]!.url });
  await cancel(1);
  expect(sessions[1]!.status).toBe("expired");
  expect((await checkout()).status).toBe(200);
  expect(sessions).toHaveLength(3);
});

test("a delayed license on the previous price requires a paid checkout and a single item", async () => {
  const { id, checkout, item, paid, payments, send } = await fixture();
  await checkout();
  item.price.id = "year_previous";
  const session = { id: "cs_0", customer: "cus_one", mode: "payment", amount_total: 9900 };
  await send("checkout.session.completed", { ...session, payment_status: "unpaid" });
  item.quantity = 2;
  expect((await paid()).status).toBe(503);
  item.quantity = 1;
  expect(await payments.licenses.get(id)).toBeNull();
  expect(
    (await send("checkout.session.async_payment_succeeded", { ...session, payment_status: "paid" })).status,
  ).toBe(200);
  expect(await payments.licenses.get(id)).toBeTruthy();
});

test("refund before purchase, partial refunds, reversals and expired purchases", async () => {
  const { id, checkout, paid, payments, charge, send, request, headers } = await fixture(true);
  await checkout();
  const refund = () => send("charge.refunded", { id: "ch_1" });
  expect((await refund()).status).toBe(200);
  await paid();
  expect(await payments.licenses.get(id)).toBeNull();
  charge.amount_refunded = 100;
  await refund();
  expect(await payments.licenses.get(id)).toBeTruthy();
  charge.amount_refunded = charge.amount;
  await refund();
  expect(await payments.licenses.get(id)).toBeNull();
  expect((await request("/licenses/certificate", undefined, headers)).status).toBe(404);
  expect((await checkout()).status).toBe(200);
  await paid(1, Date.UTC(2019, 0, 1) / 1000);
  expect(await payments.licenses.get(id)).toBeNull();
});

test("two simultaneous deliveries and a refund affect only the targeted year", async () => {
  const { checkout, paid, payments, id, charge, send, created } = await fixture();
  await checkout();
  const responses = await Promise.all([paid(), paid()]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  const first = (await payments.licenses.get(id))!.expiresAt;
  await checkout(first.toISOString());
  await paid(1, created + 1);
  charge.payment_intent = "cs_1";
  await send("charge.refunded", { id: "ch_2" });
  expect((await payments.licenses.get(id))!.expiresAt).toEqual(first);
  charge.amount_refunded = 0;
  await send("refund.failed", { charge: "ch_2" });
  expect(+(await payments.licenses.get(id))!.expiresAt).toBeGreaterThan(+first);
});

test("unavailable Stripe blocks replacement and late asynchronous failure unlocks the account", async () => {
  const { checkout, client, sessions, send } = await fixture();
  await checkout();
  Object.assign(client.checkout.sessions, {
    retrieve: async () => {
      throw new Error("offline");
    },
  });
  expect((await checkout()).status).toBe(503);
  expect(sessions).toHaveLength(1);
  await send("checkout.session.async_payment_failed", { id: "cs_0", mode: "payment" });
  expect((await checkout()).status).toBe(200);
});

test("leap day validity ends at the exact UTC boundary and expired certificates fail offline", async () => {
  const { id, payments, checkout, paid, request, headers } = await fixture(true);
  await checkout();
  const start = Date.parse("2024-02-29T12:00:00Z");
  expect((await paid(0, start / 1000)).status).toBe(200);
  const end = new Date("2025-02-28T12:00:00Z");
  try {
    setSystemTime(new Date(+end - 1000));
    const certificate = (await (await request("/licenses/certificate", undefined, headers)).json()).token;
    expect((await payments.licenses.get(id))!.expiresAt).toEqual(end);
    setSystemTime(end);
    expect(await payments.licenses.get(id)).toBeNull();
    await expect(verifyLicense(certificate, { publicKey, product, userId: id })).rejects.toThrow("exp");
  } finally {
    setSystemTime();
  }
});

test("license checkout requires the signed-in account and cannot read another user's proof", async () => {
  const { request, checkout, paid, id } = await fixture(true);
  expect((await request("/stripe/checkout", { license: "pro" })).status).toBe(401);
  await checkout();
  await paid();
  const signup = await request("/sign-up/email", {
    email: "other@example.org",
    name: "Other",
    password: "local-only",
  });
  const other = { cookie: signup.headers.get("set-cookie")!.split(";")[0]! };
  expect((await request("/licenses/certificate", undefined, other)).status).toBe(404);
  expect((await request("/licenses/certificate?userId=" + id, undefined, other)).status).toBe(400);
});
