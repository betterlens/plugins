import { expect, test } from "bun:test";
import { catalog } from "../src/catalog.js";
import { verifyCatalog } from "../src/verify.js";

const stripe = {
  subscriptions: { pro: { credits: 100, stripe: { product: "prod_monthly", price: "monthly" } } },
  packs: { small: { credits: 20, stripe: { product: "prod_pack", price: "pack" } } },
  licenses: { annual: { stripe: { product: "prod_license", price: "license" } } },
};
const rc = {
  subscriptions: { pro: { credits: 100, revenuecat: { ios: "pro", android: "pro:m" } } },
  packs: { small: { credits: 20, revenuecat: { ios: "pack", android: "pack" } } },
};

test("strict catalog rejects missing fields, incompatible providers, old keys and ambiguous prices", () => {
  const pro = stripe.subscriptions.pro;
  for (const bad of [
    {},
    { subscriptions: {} },
    { subscriptions: { free: pro } },
    { subscriptions: { pro, Pro: pro } },
    { subscriptions: { pro: { stripe: pro.stripe } } },
    { subscriptions: { pro: { credits: 10, stripe: "price_monthly" } } },
    { packs: { small: { credits: 10, stripe: { product: "prod_pack" } } } },
    { licenses: { pro: { stripe: { price: "price_year" } } } },
    { subscriptions: { pro: { credits: 10 } } },
    { subscriptions: { pro: { ...pro, credits: -1 } } },
    { subscriptions: { pro: { ...pro, credits: 0.1 } } },
    { subscriptions: { pro: { ...pro, stripe_annual: "annual" } } },
    { ...stripe, licenses: { pro: { stripe: { ...pro.stripe, price: "year" } } } },
    { ...stripe, licenses: { pro: { stripe: { ...pro.stripe, product: "prod_year" } } } },
    { packs: { small: { ...pro, credits: 0 } } },
    { licenses: { pro } },
    { licenses: { pro: { stripe: pro.stripe, maxDevices: 0 } } },
    { licenses: { pro: { stripe: pro.stripe, maxReplacementsPerMonth: -1 } } },
    { subscriptions: { pro: { ...pro, maxDevices: 2 } } },
    { licenses: { pro: { stripe: { ...pro.stripe, product: " " } } } },
    { ...stripe, providers: ["stripe"] },
    { plans: { pro } },
    rc,
  ])
    expect(() => catalog(bad, ["stripe"])).toThrow();
  expect(() => catalog(rc, ["revenuecat"])).toThrow("entitlement");
  expect(() =>
    catalog({ packs: { bad: { credits: 1, revenuecat: { ios: "a" } } } }, ["revenuecat"]),
  ).toThrow();
  expect(() =>
    catalog(
      { ...rc, packs: { p: { credits: 1, revenuecat: { ios: "abc", android: "pro:m" } } } },
      ["revenuecat"],
      "paid",
    ),
  ).toThrow("Duplicate");
  expect(() => catalog(stripe, ["revenuecat", "stripe"], "paid")).toThrow();
  expect(() => catalog({ licenses: stripe.licenses }, ["revenuecat"])).toThrow();
  const accessOnly = { subscriptions: { basic: { ...pro, credits: 0 } } };
  expect(catalog(accessOnly, ["stripe"]).hasCredits).toBe(false);
  expect(catalog({ packs: rc.packs }, ["revenuecat"]).hasSubscriptions).toBe(false);
});

test("Stripe verification checks product ownership, active prices, mode and billing frequency", async () => {
  const settings = { billing: stripe, stripe: { secret_key: "test-only", livemode: false } };
  const verify = (override = {}) =>
    verifyCatalog(settings, async (url, init) => {
      expect(url.startsWith("https://api.stripe.com/v1/prices/")).toBe(true);
      expect(init.headers).toEqual({ authorization: "Bearer test-only" });
      const id = url.split("/").pop();
      const recurring =
        id === "pack" ? null : { interval: id === "monthly" ? "month" : "year", interval_count: 1 };
      return Response.json({
        id,
        product: "prod_" + id,
        active: true,
        livemode: false,
        recurring,
        type: recurring ? "recurring" : "one_time",
        ...(id === "monthly" ? override : {}),
      });
    });
  expect(await verify()).toBe(3);
  for (const override of [
    { product: "prod_pack" },
    { active: false },
    { livemode: true },
    { type: "one_time" },
    { recurring: { interval: "year", interval_count: 1 } },
    { recurring: { interval: "month", interval_count: 2 } },
  ])
    await expect(verify(override)).rejects.toThrow();
  await expect(verifyCatalog(settings, async () => new Response(null, { status: 404 }))).rejects.toThrow(
    "404",
  );
});

test("RevenueCat verification checks both stores, pagination, duration and entitlement membership", async () => {
  const settings = {
    billing: rc,
    revenuecat: { project_id: "proj", entitlement: "paid", verification_key: "read-only" },
  };
  const verify = (changes = {}, attached = ["ios", "play"]) =>
    verifyCatalog(settings, async (url, init) => {
      expect(init.headers).toEqual({ authorization: "Bearer read-only" });
      const path = url.replace("https://api.revenuecat.com/v2/projects/proj/", "");
      if (path === "entitlements") return Response.json({ items: [{ id: "ent", lookup_key: "paid" }] });
      if (path === "entitlements/ent/products")
        return Response.json({ items: attached.map((id) => ({ id })) });
      if (path === "products?expand=items.app")
        return Response.json({
          items: [
            {
              id: "ios",
              store_identifier: "pro",
              type: "subscription",
              app: { type: "app_store" },
              subscription: { duration: "P1M" },
              ...changes,
            },
          ],
          next_page: "/v2/projects/proj/products?starting_after=ios",
        });
      expect(path).toBe("products?starting_after=ios");
      return Response.json({
        items: [
          {
            id: "play",
            store_identifier: "pro:m",
            type: "subscription",
            app: { type: "play_store" },
            subscription: { duration: "P1M" },
          },
          { id: "small", store_identifier: "pack", type: "consumable", app: { type: "app_store" } },
          { id: "play-small", store_identifier: "pack", type: "consumable", app: { type: "play_store" } },
        ],
      });
    });
  expect(await verify()).toBe(4);
  await expect(verify({ app: { type: "play_store" } })).rejects.toThrow("Unknown");
  await expect(verify({ subscription: { duration: "P1Y" } })).rejects.toThrow("duration");
  await expect(verify({}, ["ios"])).rejects.toThrow("entitlement");
  await expect(verify({}, ["ios", "play", "extra"])).rejects.toThrow("Unmapped");
  await expect(verify({}, ["ios", "play", "small"])).rejects.toThrow("consumable");
});

test("both providers share allowances and keep their product IDs separate", async () => {
  const billing = {
    subscriptions: {
      creator: {
        credits: 27,
        stripe: { product: "shared", price: "monthly" },
        revenuecat: { ios: "shared", android: "shared" },
      },
    },
  };
  const c = catalog(billing, ["stripe", "revenuecat"], "paid");
  expect(c.names).toEqual(["free", "creator"]);
  expect(c.stripe.products.shared).toBe("creator");
  expect(c.revenuecat.products["app_store:shared"]).toBe("creator");
  expect(c.allowances.creator).toBe(27);
  expect(() => catalog(billing, [])).toThrow();
  expect(() => catalog(billing, ["stripe"])).toThrow("revenuecat");
  expect(() => catalog(billing, ["revenuecat"], "paid")).toThrow("stripe");
  const parsed = Bun.TOML.parse(`
    [subscriptions.creator]
    credits = 27
    stripe = { product = "shared", price = "monthly" }
    revenuecat = { ios = "shared", android = "shared" }
  `);
  expect(parsed).toEqual(billing);
});

test("mobile packs alone verify both stores without an entitlement or subscription lookup", async () => {
  const count = await verifyCatalog(
    { billing: { packs: rc.packs }, revenuecat: { project_id: "proj", verification_key: "read-only" } },
    async (url) => {
      expect(url.endsWith("/products?expand=items.app")).toBe(true);
      return Response.json({
        items: ["app_store", "play_store"].map((type) => ({
          id: type,
          store_identifier: "pack",
          type: "consumable",
          app: { type },
        })),
      });
    },
  );
  expect(count).toBe(2);
});

test("license verification rejects one-time prices", async () => {
  await expect(
    verifyCatalog(
      { billing: { licenses: stripe.licenses }, stripe: { secret_key: "test", livemode: false } },
      async () =>
        Response.json({
          id: "license",
          product: "prod_license",
          active: true,
          livemode: false,
          type: "one_time",
          recurring: null,
        }),
    ),
  ).rejects.toThrow("Wrong Stripe price");
});

test("the subscription example offers monthly credits and packs on web and mobile", async () => {
  const text = await Bun.file(new URL("../examples/subscriptions.toml", import.meta.url)).text();
  const c = catalog(Bun.TOML.parse(text), ["stripe", "revenuecat"], "paid");
  expect(c.allowances.pro).toBe(100);
  expect(c.hasPacks).toBe(true);
  expect(c.licenseNames).toEqual([]);
});

test("the license example works without subscriptions or credits", async () => {
  const text = await Bun.file(new URL("../examples/licenses.toml", import.meta.url)).text();
  const c = catalog(Bun.TOML.parse(text), ["stripe"]);
  expect(c.licenseNames).toEqual(["pro"]);
  expect(c.hasSubscriptions).toBe(false);
  expect(c.hasCredits).toBe(false);
});
