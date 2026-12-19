import { expect, spyOn, test } from "bun:test";
import { organization } from "better-auth/plugins";
import { connector } from "../src/index.js";
import { billing } from "../../billing/src/index.js";
import { clock, setup, token, sessionStorage } from "../../../tests/helpers.js";
const key = "test-only-connector-key-exclusive-1234";
const headers = { authorization: "Bearer " + key };
const base = "/betterlens/";

test("only the dedicated key grants read access, even to a signed-in user", async () => {
  expect(() => connector({ apiKey: "short" })).toThrow();
  const plugin = connector({ apiKey: key });
  expect("schema" in plugin).toBe(false);
  const { request } = await setup([plugin]);
  const signup = await request("/sign-up/email", {
    email: "demo@example.org",
    name: "Demo",
    password: "local-only",
  });
  const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
  for (const path of [
    "features",
    "overview",
    "users",
    "users/id",
    "sessions",
    "organizations",
    "organizations/org/members",
    "billing",
    "billing/subscriptions",
    "billing/credits",
    "billing/licenses",
  ]) {
    const invalid: Record<string, string>[] = [{ cookie }, { authorization: "Bearer " + token }];
    for (const args of invalid) {
      expect((await request(base + path, undefined, args)).status).toBe(401);
    }
    expect((await request(base + path, {}, headers)).ok).toBe(false);
  }
  const get = (path: string) => request(base + path, undefined, headers);
  const features = await get("features");
  expect(features.headers.get("cache-control")).toContain("no-store");
  expect(await features.json()).toEqual({
    version: 1,
    nameSearch: false,
    sessions: true,
    organizations: false,
    plans: false,
    licenses: false,
    credits: false,
  });
  expect((await get("users?name=Demo")).status).toBe(404);
  expect((await get("organizations")).status).toBe(404);
  expect((await get("billing")).status).toBe(404);
  for (const kind of ["subscriptions", "credits", "licenses"]) {
    expect((await get("billing/" + kind)).status).toBe(404);
  }
  for (const path of [
    "users?provider=google",
    "users?limit=101",
    "users?page=0",
    "users?sort=token",
    "sessions?foo=bar",
    "billing/credits?limit=100",
    "billing/subscriptions?page=99999",
    "billing/licenses?before=a&after=b",
    "billing/licenses?before=",
  ])
    expect((await get(path)).status).toBe(400);
});

test("name searches are explicit, bounded and never sort, count or page through matches", async () => {
  const { adapter, user, request } = await setup([connector({ apiKey: key, experimentalNameSearch: true })]);
  const get = (path: string) => request(base + path, undefined, headers);
  expect((await (await get("features")).json()).nameSearch).toBe(true);
  for (let i = 0; i < 26; i++) await user(i + "@example.org");
  const { id } = await user("adrian@example.org");
  await adapter.update({
    model: "user",
    where: [{ field: "id", value: id }],
    update: { name: "Adrian Pérez", emailVerified: false },
  });
  const many = spyOn(adapter, "findMany");
  const count = spyOn(adapter, "count");
  for (const query of [
    "name=",
    "name=ab",
    "name=a-b-c",
    "name=%25abc",
    "name=abc_",
    "name=abc%5C",
    "name=abc&q=id",
    "name=abc&sort=email",
    "name=abc&page=2",
    "name=abc&limit=100",
  ]) {
    expect((await get("users?" + query)).status).toBe(400);
  }
  expect(many).not.toHaveBeenCalled();
  const result = await (await get("users?name=eST")).json();
  expect(result.users).toHaveLength(25);
  expect(result.hasMore).toBe(false);
  expect(many).toHaveBeenCalledTimes(3);
  const [query] = many.mock.calls[0]!;
  expect(query.limit).toBe(25);
  expect(query.sortBy).toBeUndefined();
  expect(query.offset).toBeUndefined();
  expect(await (await get("users?name=%20P%C3%A9r%20&verified=false")).json()).toMatchObject({
    users: [{ id, providers: [], sessions: 0 }],
  });
  for (const query of ["name=Adrian&verified=true", "q=Adrian", "name=example"]) {
    expect((await (await get("users?" + query)).json()).users).toEqual([]);
  }
  expect(count).not.toHaveBeenCalled();
});

test("filtered users, sessions, counts and organizations only expose approved fields", async () => {
  const { request, user, adapter } = await setup([connector({ apiKey: key }), organization()]);
  const { id } = await user("demo@example.org");
  await user("other@example.org");
  const now = new Date();
  const PRIVATE = "never-return-this";
  await adapter.create({
    model: "account",
    data: {
      userId: id,
      providerId: "google",
      accountId: "account",
      accessToken: PRIVATE,
      password: PRIVATE,
      createdAt: now,
      updatedAt: now,
    },
  });
  for (const ms of [60000, -60000])
    await adapter.create({
      model: "session",
      data: {
        userId: id,
        token: PRIVATE + ms,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(+now + ms),
      },
    });
  const org = await adapter.create<{ id: string } & Record<string, unknown>>({
    model: "organization",
    data: { name: "Acorn", slug: "acorn", createdAt: now, metadata: PRIVATE },
  });
  await adapter.create({
    model: "member",
    data: { userId: id, organizationId: org.id, role: "owner", createdAt: now },
  });
  async function get(path: string) {
    const res = await request(base + path, undefined, headers);
    const raw = await res.text();
    expect(res.status).toBe(200);
    expect(raw).not.toContain(PRIVATE);
    return JSON.parse(raw);
  }
  expect(await get("overview")).toMatchObject({ users: 2, sessions: 1, new7: 2, new30: 2 });
  expect(await get("users?verified=true&limit=1&sort=email&order=asc")).toMatchObject({
    hasMore: true,
    users: [{ id, providers: ["google"], sessions: 1 }],
  });
  expect((await get("users?q=DEMO%40example.org")).users).toHaveLength(1);
  expect((await get("users?q=demo")).users).toHaveLength(0);
  expect((await get("users/" + id)).accounts[0].accountId).toBe("account");
  expect((await get("sessions")).items).toHaveLength(1);
  expect((await get("organizations")).items[0]).toEqual({
    id: org.id,
    name: "Acorn",
    slug: "acorn",
    createdAt: now.toISOString(),
  });
  expect((await get("organizations/" + org.id + "/members")).items[0].role).toBe("owner");
  expect((await request(base + "organizations/missing/members", undefined, headers)).status).toBe(404);
});

for (const storeSessionInDatabase of [false, true]) {
  test("secondary storage with SQL sessions " + storeSessionInDatabase, async () => {
    const { secondaryStorage } = sessionStorage();
    const { request } = await setup([connector({ apiKey: key })], undefined, {
      secondaryStorage,
      session: { storeSessionInDatabase },
    });
    const signup = await request("/sign-up/email", {
      email: "one@example.org",
      name: "One",
      password: "local-only",
    });
    const { user } = await signup.json();
    const get = async (path: string) => {
      const result = await request(base + path, undefined, headers);
      expect(result.status).toBe(200);
      return result.json();
    };
    expect((await get("features")).sessions).toBe(storeSessionInDatabase);
    const count = storeSessionInDatabase ? 1 : null;
    expect((await get("overview")).sessions).toBe(count);
    expect((await get("users")).users[0].sessions).toBe(count);
    const profile = await get("users/" + user.id);
    expect(profile.id).toBe(user.id);
    if (storeSessionInDatabase) {
      expect(profile.sessions).toHaveLength(1);
      expect((await get("sessions")).items).toHaveLength(1);
    } else {
      expect(profile.sessions).toBeNull();
      expect((await request(base + "sessions", undefined, headers)).status).toBe(404);
    }
  });
}

test("billing visibility is opt-in and never creates a wallet or releases an expired hold", async () => {
  for (const enabled of [false, true]) {
    const bill = billing({ credits: { initialCredits: 10, reservationTimeoutSeconds: 1 } });
    const { user, request, adapter } = await setup([connector({ apiKey: key, billing: enabled }), bill]);
    const { id } = await user();
    const read = () => request(base + "billing?userId=" + id, undefined, headers);
    expect((await read()).status).toBe(enabled ? 200 : 404);
    expect(await adapter.count({ model: "billingWallets" })).toBe(0);
    if (!enabled) continue;
    await bill.credits.reserve(id, Bun.randomUUIDv7(), 5);
    expect(await (await request(base + "billing", undefined, headers)).json()).toEqual({
      activeSubscriptions: null,
      wallets: 1,
    });
    await adapter.updateMany({
      model: "billingUsage",
      where: [{ field: "userId", value: id }],
      update: { expiresAt: new Date(1) },
    });
    expect(await (await read()).json()).toMatchObject({
      credits: { period: 0, permanent: 5, reserved: 5, available: 5 },
    });
    expect(
      await adapter.count({ model: "billingUsage", where: [{ field: "status", value: "pending" }] }),
    ).toBe(1);
  }
});

test("mobile-only billing exposes stored plans without a Stripe column, wallet, or provider call", async () => {
  let reads = 0;
  const mobile = billing({
    catalog: { subscriptions: { pro: { credits: 0, revenuecat: { ios: "monthly", android: "monthly" } } } },
    providers: {
      revenuecat: {
        apiKey: "test",
        environment: "SANDBOX",
        entitlement: "paid",
        webhookToken: token,
        fetch: async () => {
          reads++;
          throw new Error("Unexpected provider lookup");
        },
      },
    },
  });
  const visibility = connector({ apiKey: key, billing: true });
  const { request, adapter, user } = await setup([mobile, visibility]);
  expect("billingWallets" in mobile.schema).toBe(false);
  expect("stripeCheckoutSessionId" in mobile.schema.billingAccounts!.fields).toBe(false);
  expect("stripeCustomerId" in mobile.schema.billingAccounts!.fields).toBe(false);
  const { id } = await user();
  const where = [{ field: "userId", value: id }];
  const get = async () => await (await request(base + "billing?userId=" + id, undefined, headers)).json();
  expect(await get()).toMatchObject({ plan: "free", source: null });
  await adapter.create({
    model: "billingAccounts",
    data: {
      userId: id,
      plan: "pro",
      subscriptionSource: "ios",
      subscriptionId: "do-not-expose",
      subscriptionConflict: "android",
      planExpiresAt: new Date(Date.now() + 60000),
    },
  });
  expect(await (await request(base + "billing", undefined, headers)).json()).toMatchObject({
    activeSubscriptions: 1,
  });
  const data = await get();
  expect(data).toMatchObject({ plan: "pro", source: "ios", conflict: "android", credits: null });
  expect(JSON.stringify(data)).not.toContain("do-not-expose");
  const list = async () => (await request(base + "billing/subscriptions", undefined, headers)).json();
  expect((await list()).items).toEqual([
    {
      userId: id,
      name: "Test",
      email: "test@example.com",
      plan: "pro",
      source: "ios",
      expiresAt: data.expiresAt,
    },
  ]);
  expect((await request(base + "billing/credits", undefined, headers)).status).toBe(404);
  await adapter.update({ model: "billingAccounts", where, update: { planExpiresAt: new Date(1) } });
  expect(await list()).toEqual({ items: [] });
  expect(await (await request(base + "billing", undefined, headers)).json()).toMatchObject({
    activeSubscriptions: 0,
  });
  expect(await get()).toEqual({
    plan: "free",
    source: null,
    expiresAt: null,
    conflict: "android",
    credits: null,
    licenses: null,
  });
  expect(reads).toBe(0);
});

/* The number of reads must stay independent of the size of the tables. */
test("overview, directory and detail have fixed query budgets even with many linked accounts", async () => {
  const { request, adapter, user } = await setup([connector({ apiKey: key })]);
  const { id } = await user();
  const now = new Date();
  for (let i = 0; i < 501; i++) {
    await adapter.create({
      model: "account",
      data: { userId: id, providerId: "google", accountId: "account-" + i, createdAt: now, updatedAt: now },
    });
  }
  const many = spyOn(adapter, "findMany");
  const one = spyOn(adapter, "findOne");
  const count = spyOn(adapter, "count");
  async function get(path: string, budget: number) {
    many.mockClear();
    one.mockClear();
    count.mockClear();
    const res = await request(base + path, undefined, headers);
    expect(res.status).toBe(200);
    expect(many.mock.calls.length + one.mock.calls.length + count.mock.calls.length).toBe(budget);
    for (const [query] of many.mock.calls) expect(query.limit).toBeLessThanOrEqual(501);
    return res.json();
  }
  expect(await get("overview", 5)).not.toHaveProperty("providers");
  const page = await get("users", 3);
  expect(page.users[0].providers).toBeNull();
  expect(page.hasMore).toBe(false);
  const detail = await get("users/" + id, 3);
  expect(detail.accounts).toHaveLength(100);
  expect(detail.moreAccounts).toBe(true);
});

const stripe = {
  client: {
    customers: {},
    checkout: {},
    subscriptions: {},
    webhooks: {
      constructEventAsync() {
        throw new Error("No provider calls");
      },
    },
  },
  webhookSecret: "local",
  live: false,
  returnUrl: "https://example.org",
};

function licensePlugin() {
  return billing({
    catalog: {
      licenses: {
        desktop: { stripe: { product: "prod_annual", price: "annual" } },
        team: { stripe: { product: "prod_team", price: "team" } },
      },
    },
    providers: { stripe },
  });
}

test("Stripe customers with only packs, licenses or an open checkout are not subscribers", async () => {
  const time = clock();
  const bill = billing({
    catalog: {
      subscriptions: { pro: { credits: 0, stripe: { product: "prod_month", price: "month" } } },
      packs: { small: { credits: 10, stripe: { product: "prod_pack", price: "pack" } } },
      licenses: { desktop: { stripe: { product: "prod_year", price: "year" } } },
    },
    providers: { stripe },
    credits: { now: time.now },
  });
  const { adapter, user, request } = await setup([bill, connector({ apiKey: key, billing: true })]);
  const read = async (path: string) => (await request(base + "billing" + path, undefined, headers)).json();
  const pack = await user("pack@example.org");
  const license = await user("desktop@example.org");
  const checkout = await user("checkout@example.org");
  for (const { id } of [pack, license, checkout]) {
    await adapter.create({ model: "billingAccounts", data: { userId: id, stripeCustomerId: "cus_" + id } });
  }
  await bill.credits.purchase(pack.id, "pack", 10);
  await adapter.create({
    model: "billingLicensePayments",
    data: { userId: license.id, license: "desktop", paidAt: time.now(), refunded: false, reference: "year" },
  });
  expect((await read("/credits")).items[0].userId).toBe(pack.id);
  expect((await read("/licenses")).items[0].userId).toBe(license.id);
  expect(await read("/subscriptions")).toEqual({ items: [] });
  expect((await read("")).activeSubscriptions).toBe(0);

  await adapter.update({
    model: "billingAccounts",
    where: [{ field: "userId", value: pack.id }],
    update: { plan: "pro", subscriptionSource: "web", planExpiresAt: new Date(+time.now() + 60000) },
  });
  expect((await read("/subscriptions")).items.map((item: { userId: string }) => item.userId)).toEqual([
    pack.id,
  ]);
  expect((await read("")).activeSubscriptions).toBe(1);
  time.advance(60000);
  expect(await read("/subscriptions")).toEqual({ items: [] });
  expect((await read("")).activeSubscriptions).toBe(0);
  expect((await read("?userId=" + pack.id)).plan).toBe("free");
});

test("license-only projects show active licenses without payment references or extra billing features", async () => {
  const plugin = licensePlugin();
  const { request, adapter, user } = await setup([connector({ apiKey: key, billing: true }), plugin]);
  const { id } = await user();
  const read = async (path: string) => (await request(base + path, undefined, headers)).json();
  expect(await read("features")).toMatchObject({ plans: false, credits: false, licenses: true });
  expect(await read("billing")).toEqual({ wallets: null, activeSubscriptions: null });
  const path = "billing?userId=" + id;
  expect((await read(path)).licenses).toEqual([]);
  const paidAt = new Date(Date.now() - 24 * 3600000);
  for (const license of ["desktop", "team"]) {
    await adapter.create({
      model: "billingLicensePayments",
      data: {
        userId: id,
        license,
        reference: "PRIVATE-" + license,
        paidAt,
        refunded: license === "team",
      },
    });
  }
  const license = await plugin.licenses.get(id, "desktop");
  const result = await read(path);
  expect(result).toEqual({
    plan: null,
    source: null,
    expiresAt: null,
    conflict: null,
    credits: null,
    licenses: [{ license: "desktop", expiresAt: license!.expiresAt.toISOString() }],
  });
  expect((await request(base + "billing?userId=missing", undefined, headers)).status).toBe(404);
  const directory = await read("billing/licenses");
  expect(directory.items[0].licenses).toEqual([
    { license: "desktop", expiresAt: license!.expiresAt.toISOString(), status: "active" },
    { license: "team", expiresAt: null, status: "refunded" },
  ]);
  expect(JSON.stringify(directory)).not.toContain("PRIVATE");
  await adapter.updateMany({
    model: "billingLicensePayments",
    where: [{ field: "userId", value: id }],
    update: { paidAt: new Date("2020-01-01T00:00:00Z") },
  });
  expect((await read("billing/licenses")).items[0].licenses[0]).toMatchObject({
    status: "expired",
    expiresAt: "2021-01-01T00:00:00.000Z",
  });
  expect((await read(path)).licenses).toEqual([]);
});

test("billing pages use two bounded reads, including reverse pagination and expired credits", async () => {
  const bill = billing({
    catalog: {
      subscriptions: {
        pro: { credits: 100, revenuecat: { ios: "month", android: "month" } },
        plus: { credits: 0, revenuecat: { ios: "plus", android: "plus" } },
      },
    },
    providers: {
      revenuecat: { apiKey: "test", environment: "SANDBOX", entitlement: "paid", webhookToken: token },
    },
  });
  const { adapter, request, user } = await setup([bill, connector({ apiKey: key, billing: true })]);
  const expiry = new Date(Date.now() + 86400000);
  for (let i = 0; i < 27; i++) {
    const { id: userId } = await user("test" + i + "@example.org");
    await adapter.create({
      model: "billingAccounts",
      data: { userId, plan: i % 2 ? "pro" : "plus", planExpiresAt: expiry, subscriptionSource: "ios" },
    });
    await adapter.create({
      model: "billingWallets",
      data: {
        userId,
        periodCredits: 100,
        periodExpiresAt: new Date(1),
        permanentCredits: -3,
        reservedCredits: 2,
        touchedAt: new Date(),
      },
    });
  }
  const other = await user("expired@example.org");
  await adapter.create({
    model: "billingAccounts",
    data: { userId: other.id, plan: "pro", planExpiresAt: new Date(1), subscriptionSource: "ios" },
  });
  const reads = spyOn(adapter, "findMany");
  const single = spyOn(adapter, "findOne");
  const counts = spyOn(adapter, "count");
  for (const kind of ["subscriptions", "credits"]) {
    async function read(query = "") {
      reads.mockClear();
      const res = await request(base + "billing/" + kind + query, undefined, headers);
      expect(res.status).toBe(200);
      expect(reads.mock.calls.map(([q]) => q.limit)).toEqual([26, expect.any(Number)]);
      expect(reads.mock.calls[1]![0].limit).toBeLessThanOrEqual(25);
      expect(reads.mock.calls[0]![0].offset).toBeUndefined();
      return res.json();
    }
    const first = await read();
    expect(first.items).toHaveLength(25);
    expect(first.previous).toBeUndefined();
    const last = await read("?after=" + first.next);
    expect(last.items).toHaveLength(2);
    expect(last.next).toBeUndefined();
    expect(new Set([...first.items, ...last.items].map((r) => r.userId)).size).toBe(27);
    expect(await read("?before=" + last.previous)).toEqual(first);
    if (kind === "credits")
      expect(first.items[0].credits).toEqual({ available: -3, permanent: -3, reserved: 2, period: 0 });
  }
  expect(single).not.toHaveBeenCalled();
  expect(counts).not.toHaveBeenCalled();
});

test("a license page never splits a renewal or counts a refunded year", async () => {
  const bill = licensePlugin();
  const { adapter, request } = await setup([bill, connector({ apiKey: key, billing: true })]);
  const now = new Date();
  for (const id of ["a", "b"]) {
    await adapter.create({
      model: "user",
      forceAllowId: true,
      data: { id, email: id + "@example.org", name: id, emailVerified: true, createdAt: now, updatedAt: now },
    });
    for (let i = 0; i < (id === "a" ? 99 : 3); i++) {
      await adapter.create({
        model: "billingLicensePayments",
        data: {
          userId: id,
          license: "desktop",
          paidAt: new Date(+now - i * 86400000),
          refunded: i === 1,
          reference: id + i,
        },
      });
    }
  }
  const read = async (q = "") => (await request(base + "billing/licenses" + q, undefined, headers)).json();
  const first = await read();
  expect(first.items).toHaveLength(1);
  expect(first.next).toBe("a");
  const last = await read("?after=a");
  expect(last.items[0].licenses).toEqual([
    {
      license: "desktop",
      status: "active",
      expiresAt: (await bill.licenses.get("b", "desktop"))!.expiresAt.toISOString(),
    },
  ]);
  expect(await read("?before=b")).toEqual(first);
  for (const reference of ["extra-1", "extra-2"]) {
    await adapter.create({
      model: "billingLicensePayments",
      data: { userId: "a", license: "desktop", paidAt: now, refunded: false, reference },
    });
  }
  const overflow = await read();
  expect(overflow.items[0].licenses).toBeNull();
  expect(await read("?after=" + overflow.next)).toEqual(last);
});

test("a busy connector rejects excess reads and releases slots on completion", async () => {
  const { adapter, request } = await setup([connector({ apiKey: key })]);
  const gate = Promise.withResolvers<void>();
  const full = Promise.withResolvers<void>();
  let started = 0;
  const count = adapter.count.bind(adapter);
  adapter.count = async (query) => {
    if (++started === 4) full.resolve();
    await gate.promise;
    return count(query);
  };
  const read = () => request(base + "overview", undefined, headers);
  const pending = Array.from({ length: 4 }, read);
  try {
    await full.promise;
    expect((await read()).status).toBe(429);
  } finally {
    gate.resolve();
  }
  for (const response of await Promise.all(pending)) expect(response.status).toBe(200);
  expect((await read()).status).toBe(200);
});
