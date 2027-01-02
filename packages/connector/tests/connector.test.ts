import { expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { organization } from "better-auth/plugins";
import { connector } from "../src/index.js";
import { billing } from "../../billing/src/index.js";
import { waitlist } from "../../waitlist/src/index.js";
import { clock, setup, token, sessionStorage } from "../../../tests/helpers.js";
const key = "test-only-connector-key-exclusive-1234";
const headers = { authorization: "Bearer " + key };
const base = "/betterlens/";

test("invalid options never open HTTP routes or enable hidden views", () => {
  const invalid: Record<string, unknown>[] = [
    { transport: "ws" }, { transport: null }, { waitlist: "false" }, { billing: 0 },
    { experimentalNameSearch: "true" }, { waitList: false },
  ];
  for (const option of invalid) {
    expect(() => connector({ apiKey: key, ...option })).toThrow(TypeError);
  }
});

test("only the dedicated key grants read access, even to a signed-in user", async () => {
  expect(() => connector({ transport: "http", apiKey: "short" })).toThrow();
  const plugin = connector({ transport: "http", apiKey: key });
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
    "waitlist",
    "waitlist/overview",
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
    waitlist: false,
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
    "billing/licenses?limit=500",
    "billing/licenses?offset=900",
    "billing/licenses?userId=",
    "billing/licenses?search=anything",
  ])
    expect((await get(path)).status).toBe(400);
});

test("waitlist reads are unavailable when disabled or the plugin is absent", async () => {
  for (const plugins of [
    [connector({ transport: "http", apiKey: key, waitlist: false }), waitlist()],
    [connector({ transport: "http", apiKey: key })],
  ]) {
    const { request } = await setup(plugins);
    const get = (path: string) => request(base + path, undefined, headers);
    expect((await (await get("features")).json()).waitlist).toBe(false);
    expect((await get("waitlist")).status).toBe(404);
    expect((await get("waitlist/overview")).status).toBe(404);
  }
});

test("waitlist reads are authorized, paginated and independent of user signups", async () => {
  const { request, adapter } = await setup([waitlist(), connector({ transport: "http", apiKey: key })]);
  const get = (path: string) => request(base + path, undefined, headers);
  expect((await (await get("features")).json()).waitlist).toBe(true);
  for (const path of ["waitlist", "waitlist/overview"]) {
    expect((await request(base + path)).status).toBe(401);
    expect((await request(base + path, {}, headers)).ok).toBe(false);
  }
  await request("/waitlist/join", { email: "a@example.org", locale: "fr" });
  for (const [email, days] of [
    ["c@example.org", 40],
    ["b@example.org", 10],
  ] as const) {
    await adapter.create({
      model: "waitlist",
      data: { email, createdAt: new Date(Date.now() - days * 86400000) },
    });
  }
  const writes = spyOn(adapter, "create");
  const page = await get("waitlist?limit=2");
  expect(page.headers.get("cache-control")).toContain("no-store");
  expect(await page.json()).toEqual({
    items: [
      { email: "a@example.org", locale: "fr", createdAt: expect.any(String) },
      { email: "b@example.org", locale: null, createdAt: expect.any(String) },
    ],
    hasMore: true,
  });
  expect(await (await get("waitlist?page=2&limit=2")).json()).toEqual({
    items: [{ email: "c@example.org", locale: null, createdAt: expect.any(String) }],
    hasMore: false,
  });
  expect((await get("waitlist?limit=101")).status).toBe(400);
  expect(await (await get("waitlist/overview")).json()).toEqual({
    asOf: expect.any(String),
    total: 3,
    new7: 1,
    new30: 2,
  });
  expect((await (await get("overview")).json()).users).toBe(0);
  expect(writes).not.toHaveBeenCalled();
});

test("name searches are explicit, bounded and never sort, count or page through matches", async () => {
  const { adapter, user, request } = await setup([connector({ transport: "http", apiKey: key, experimentalNameSearch: true })]);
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
  const { request, user, adapter } = await setup([connector({ transport: "http", apiKey: key }), organization()]);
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
    const { request } = await setup([connector({ transport: "http", apiKey: key })], undefined, {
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

test("billing can be disabled and reads never create a wallet or release an expired hold", async () => {
  for (const enabled of [false, true]) {
    const bill = billing({ credits: { initialCredits: 10, reservationTimeoutSeconds: 1 } });
    const lens = connector({ transport: "http", apiKey: key, billing: enabled ? undefined : false });
    const { user, request, adapter } = await setup([lens, bill, waitlist()]);
    const { id } = await user();
    const read = () => request(base + "billing?userId=" + id, undefined, headers);
    const features = await (await request(base + "features", undefined, headers)).json();
    expect(features.credits).toBe(enabled);
    expect(features.waitlist).toBe(true);
    expect((await read()).status).toBe(enabled ? 200 : 404);
    expect(await adapter.count({ model: "billingAccounts" })).toBe(0);
    if (!enabled) {
      for (const path of ["billing", "billing/credits", "billing/subscriptions", "billing/licenses"]) {
        expect((await request(base + path, undefined, headers)).status).toBe(404);
      }
      continue;
    }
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
      usage: { consumed: 0, requests: 0 },
    });
    expect(
      await adapter.count({ model: "billingUsage", where: [{ field: "status", value: "pending" }] }),
    ).toBe(1);
  }
});

test("the billing profile shares only aggregate usage for the current period", async () => {
  const bill = billing({ credits: { initialCredits: 10, serviceToken: token } });
  const lens = connector({ transport: "http", apiKey: key });
  const { user, request } = await setup([lens, bill]);
  const { id } = await user();
  const auth = { authorization: "Bearer " + token };
  const group = { ...auth, "X-BetterLens-Request-Id": crypto.randomUUID() };
  const op = () => ({ userId: id, operationId: Bun.randomUUIDv7() });
  const hold = op();
  expect((await request("/credits/reserve", { ...hold, amount: 5 }, group)).ok).toBe(true);
  expect((await request("/credits/settle", { ...hold, actual: 2 }, auth)).ok).toBe(true);
  expect((await request("/credits/consume", { ...op(), amount: 3 }, group)).ok).toBe(true);
  expect((await request("/credits/consume", { ...op(), amount: 2 }, auth)).ok).toBe(true);
  const profile = await (await request(base + "billing?userId=" + id, undefined, headers)).json();
  expect(profile.usage).toEqual({ consumed: 7, requests: 2 });
  expect(profile.credits.available).toBe(3);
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
  const visibility = connector({ transport: "http", apiKey: key });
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
      subscriptionSource: "ios",
      subscriptionId: "do-not-expose",
      subscriptionConflict: "android",
    },
  });
  await adapter.create({
    model: "billingPeriods",
    data: {
      userId: id,
      plan: "pro",
      periodId: "month",
      subscriptionSource: "ios",
      enabled: true,
      startsAt: new Date(0),
      endsAt: new Date(Date.now() + 60000),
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
  await adapter.update({ model: "billingPeriods", where, update: { endsAt: new Date(1) } });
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
  const { request, adapter, user } = await setup([connector({ transport: "http", apiKey: key })]);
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
  livemode: false,
  returnUrl: "https://example.org",
};


function licenseRow(userId: string, id: string, license = "desktop", status = "active") {
  return {
    userId,
    license,
    status,
    expiresAt: new Date("2099-01-01T00:00:00Z"),
    subscriptionId: "PRIVATE-" + id,
    revision: "PRIVATE",
    cancelAtPeriodEnd: false,
  };
}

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
  const { adapter, user, request } = await setup([bill, connector({ transport: "http", apiKey: key })]);
  const read = async (path: string) => (await request(base + "billing" + path, undefined, headers)).json();
  const pack = await user("pack@example.org");
  const license = await user("desktop@example.org");
  const checkout = await user("checkout@example.org");
  for (const { id } of [pack, license, checkout]) {
    await adapter.create({ model: "billingAccounts", data: { userId: id, stripeCustomerId: "cus_" + id } });
  }
  await bill.credits.purchase(pack.id, "pack", 10);
  await adapter.create({
    model: "billingLicenses",
    data: licenseRow(license.id, "year"),
  });
  expect((await read("/credits")).items[0].userId).toBe(pack.id);
  expect((await read("/licenses")).items[0].userId).toBe(license.id);
  expect(await read("/subscriptions")).toEqual({ items: [] });
  expect((await read("")).activeSubscriptions).toBe(0);

  await adapter.create({
    model: "billingPeriods",
    data: {
      userId: pack.id,
      periodId: "month",
      enabled: true,
      startsAt: time.now(),
      plan: "pro",
      subscriptionSource: "web",
      endsAt: new Date(+time.now() + 60000),
    },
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
  const { request, adapter, user } = await setup([connector({ transport: "http", apiKey: key }), plugin]);
  const { id } = await user();
  const read = async (path: string) => (await request(base + path, undefined, headers)).json();
  expect(await read("features")).toMatchObject({ plans: false, credits: false, licenses: true });
  expect(await read("billing")).toEqual({ wallets: null, activeSubscriptions: null });
  const path = "billing?userId=" + id;
  expect((await read(path)).licenses).toEqual([]);
  const expiresAt = "2099-01-01T00:00:00.000Z";
  for (const license of ["desktop", "team"]) {
    await adapter.create({
      model: "billingLicenses",
      forceAllowId: true,
      data: { id: license, ...licenseRow(id, license, license, license === "team" ? "refunded" : "active") },
    });
  }
  const result = await read(path);
  expect(result).toEqual({
    plan: null,
    source: null,
    expiresAt: null,
    conflict: null,
    credits: null,
    licenses: [{ license: "desktop", expiresAt }],
  });
  expect((await request(base + "billing?userId=missing", undefined, headers)).status).toBe(404);
  const directory = await read("billing/licenses");
  expect(directory.items[0].licenses).toEqual([
    { id: "desktop", license: "desktop", expiresAt, status: "active" },
    { id: "team", license: "team", expiresAt, status: "refunded" },
  ]);
  expect(JSON.stringify(directory)).not.toContain("PRIVATE");
  await adapter.updateMany({
    model: "billingLicenses",
    where: [{ field: "userId", value: id }],
    update: { expiresAt: new Date("2021-01-01T00:00:00Z") },
  });
  expect((await read("billing/licenses")).items[0].licenses[0]).toMatchObject({
    status: "expired",
    expiresAt: "2021-01-01T00:00:00.000Z",
  });
  expect((await read(path)).licenses).toEqual([]);
});

test("billing pages use bounded batch reads, including reverse pagination and expired credits", async () => {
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
  const { adapter, request, user } = await setup([bill, connector({ transport: "http", apiKey: key })]);
  const expiry = new Date(Date.now() + 86400000);
  for (let i = 0; i < 27; i++) {
    const { id: userId } = await user("test" + i + "@example.org");
    await adapter.create({
      model: "billingPeriods",
      data: {
        userId,
        periodId: "month",
        enabled: true,
        startsAt: new Date(0),
        plan: i % 2 ? "pro" : "plus",
        endsAt: expiry,
        subscriptionSource: "ios",
      },
    });
    await adapter.create({
      model: "billingAccounts",
      data: {
        userId,
        openingCredits: 0,
        permanentCredits: -3,
        reservedCredits: 2,
        touchedAt: new Date(),
      },
    });
  }
  const other = await user("expired@example.org");
  await adapter.create({
    model: "billingPeriods",
    data: {
      userId: other.id,
      periodId: "month",
      enabled: true,
      startsAt: new Date(0),
      plan: "pro",
      endsAt: new Date(1),
      subscriptionSource: "ios",
    },
  });
  const reads = spyOn(adapter, "findMany");
  const single = spyOn(adapter, "findOne");
  const counts = spyOn(adapter, "count");
  for (const kind of ["subscriptions", "credits"]) {
    async function read(query = "") {
      reads.mockClear();
      const res = await request(base + "billing/" + kind + query, undefined, headers);
      expect(res.status).toBe(200);
      expect(reads.mock.calls.map(([q]) => q.limit)).toEqual(
        kind === "credits" ? [26, expect.any(Number), expect.any(Number)] : [26, expect.any(Number)],
      );
      for (const [query] of reads.mock.calls.slice(1)) expect(query.limit).toBeLessThanOrEqual(25);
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

test("license cursors cover large owners with two bounded reads and no counts or writes", async () => {
  const { adapter, request, user } = await setup([
    licensePlugin(),
    connector({ transport: "http", apiKey: key }),
  ]);
  const owner = await user();
  const other = await user("second@example.org");
  for (let i = 0; i < 104; i++) {
    const id = "license-" + String(i).padStart(3, "0");
    await adapter.create({
      model: "billingLicenses",
      forceAllowId: true,
      data: {
        id,
        ...licenseRow(i === 1 ? other.id : owner.id, id, "desktop", i === 0 ? "active" : "canceled"),
      },
    });
  }
  const reads = spyOn(adapter, "findMany");
  const counts = spyOn(adapter, "count");
  const single = spyOn(adapter, "findOne");
  const writes = spyOn(adapter, "updateMany");
  const path = base + "billing/licenses";
  const get = (query: string) => request(path + query, undefined, headers);
  expect((await request(path, undefined, {})).status).toBe(401);
  expect((await get("?before=x&after=y")).status).toBe(400);
  expect(reads).not.toHaveBeenCalled();
  async function read(query: string) {
    reads.mockClear();
    const response = await get(query);
    expect(response.status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(2);
    const [licenses, profiles] = reads.mock.calls;
    expect(licenses![0]).toMatchObject({
      model: "billingLicenses",
      limit: 26,
      select: ["id", "userId", "license", "status", "expiresAt"],
    });
    expect(licenses![0].offset).toBeUndefined();
    expect(profiles![0].model).toBe("user");
    expect(profiles![0].limit).toBeLessThanOrEqual(25);
    const body = await response.json();
    expect(JSON.stringify(body)).not.toContain("PRIVATE");
    return body;
  }
  const first = await read("");
  expect(first.items).toHaveLength(2);
  expect(first.next).toBe("license-024");
  const second = await read("?after=" + first.next);
  expect(await read("?before=" + second.previous)).toEqual(first);
  const seen = new Set<string>();
  let after = "";
  for (let page = 0; page < 5; page++) {
    const result = await read("?userId=" + owner.id + after);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].userId).toBe(owner.id);
    for (const row of result.items[0].licenses) seen.add(row.id);
    if (!result.next) break;
    after = "&after=" + result.next;
  }
  expect(seen.size).toBe(103);
  expect(seen.has("license-001")).toBe(false);
  expect(single).not.toHaveBeenCalled();
  expect(counts).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
  const profile = await request(base + "billing?userId=" + owner.id, undefined, headers);
  expect((await profile.json()).licenses).toHaveLength(1);
});

test("billing reads share a per-instance limit before hitting the database", async () => {
  const { adapter, request } = await setup([licensePlugin(), connector({ transport: "http", apiKey: key })]);
  const reads = spyOn(adapter, "findMany");
  const start = Date.now();
  onTestFinished(() => setSystemTime());
  setSystemTime(start);
  const read = () => request(base + "billing/licenses", undefined, headers);
  for (let i = 0; i < 15; i++) expect((await read()).status).toBe(200);
  expect((await read()).status).toBe(429);
  expect(reads).toHaveBeenCalledTimes(15);
  setSystemTime(start + 1000);
  expect((await read()).status).toBe(200);
});

test("a busy connector rejects excess reads and releases slots on completion", async () => {
  const { adapter, request } = await setup([connector({ transport: "http", apiKey: key })]);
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

test("the dashboard and wallet agree after an unused opening allowance is superseded", async () => {
  const time = clock();
  const bill = billing({
    catalog: { subscriptions: { pro: { credits: 60, stripe: { product: "prod_month", price: "month" } } } },
    providers: { stripe },
    credits: { initialCredits: 15, now: time.now },
  });
  const { user, request } = await setup([bill, connector({ transport: "http", apiKey: key })]);
  const { id } = await user();
  await bill.credits.renew(id, {
    id: "first",
    amount: 60,
    startsAt: new Date(+time.now() + 1000),
    expiresAt: new Date(+time.now() + 2000),
  });
  for (const available of [15, 60, 0]) {
    const read = async (path: string) => (await request(base + "billing" + path, undefined, headers)).json();
    expect((await read("?userId=" + id)).credits.available).toBe(available);
    expect((await read("/credits")).items[0].credits.available).toBe(available);
    expect((await bill.credits.balance(id)).available).toBe(available);
    time.advance(1000);
  }
});
