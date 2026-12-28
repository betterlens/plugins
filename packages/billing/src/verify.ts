#!/usr/bin/env bun
import { z } from "zod";
import { catalog, validInterval, type Provider } from "./catalog.js";

type Get = (url: string, init: RequestInit) => Promise<Response>;
type Catalog = ReturnType<typeof catalog>;

function reader(key: string, request: Get) {
  return async (url: string) => {
    const response = await request(url, {
      headers: { authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Catalog request failed (HTTP " + response.status + ")");
    return response.json();
  };
}

async function stripe(c: Catalog, config: unknown, request: Get) {
  const { secret_key, livemode } = z.object({ secret_key: z.string().min(1), livemode: z.boolean() }).parse(config);
  const get = reader(secret_key, request);
  const price = z.object({
    id: z.string(),
    product: z.string(),
    active: z.boolean(),
    livemode: z.boolean(),
    type: z.string(),
    recurring: z.object({ interval: z.string(), interval_count: z.number() }).nullable(),
  });
  for (const { price: id, product, kind, name } of c.stripe.entries) {
    const p = price.parse(await get("https://api.stripe.com/v1/prices/" + encodeURIComponent(id)));
    if (p.id !== id || !p.active || p.livemode !== livemode)
      throw new Error("Invalid Stripe price or mode: " + id);
    if (p.product !== product) throw new Error("Stripe price " + id + " does not belong to " + product);
    if (
      kind === "pack"
        ? p.type !== "one_time"
        : p.type !== "recurring" ||
          !validInterval(p.recurring, kind === "subscription" ? c.allowances[name] : 0)
    )
      throw new Error("Wrong Stripe price type or interval: " + id);
  }
}

/*
 * RevenueCat separates store products from entitlement links.
 * Read every page of both before checking plans and consumable packs.
 */
async function revenuecat(c: Catalog, config: unknown, request: Get) {
  const { project_id, verification_key } = z
    .object({
      project_id: z.string().regex(/^[\w-]+$/),
      verification_key: z.string().min(1),
    })
    .parse(config);
  const get = reader(verification_key, request);
  const origin = "https://api.revenuecat.com";
  const base = "/v2/projects/" + project_id + "/";
  async function list<T>(path: string, schema: z.ZodType<T>) {
    const page = z.object({ items: z.array(schema), next_page: z.string().nullish() });
    const items: T[] = [];
    let next: string | null | undefined = base + path;
    while (next) {
      const url: URL = new URL(next, origin);
      if (url.origin !== origin || !url.pathname.startsWith(base)) throw new Error("Invalid catalog page");
      const data = page.parse(await get(url.href));
      items.push(...data.items);
      next = data.next_page;
    }
    return items;
  }
  const item = z.object({ id: z.string() });
  const attached: { id: string }[] = [];
  if (c.hasSubscriptions) {
    const entitlements = await list("entitlements", item.extend({ lookup_key: z.string() }));
    const entitlement = entitlements.find((e) => e.lookup_key === c.entitlement);
    if (!entitlement) throw new Error("Unknown RevenueCat entitlement: " + c.entitlement);
    attached.push(...(await list("entitlements/" + encodeURIComponent(entitlement.id) + "/products", item)));
  }
  const products = await list(
    "products?expand=items.app",
    item.extend({
      store_identifier: z.string(),
      type: z.string().nullish(),
      app: z.object({ type: z.string() }).nullish(),
      subscription: z.object({ duration: z.string().nullish() }).nullish(),
      one_time: z.object({ is_consumable: z.boolean().nullish() }).nullish(),
    }),
  );
  const unmapped = new Set(attached.map((p) => p.id));
  for (const { id, kind, store } of c.revenuecat.entries) {
    const matches = products.filter((p) => p.store_identifier === id && p.app?.type === store);
    if (!matches.length) throw new Error("Unknown RevenueCat product: " + id);
    for (const product of matches) {
      const linked = attached.some((p) => p.id === product.id);
      if (kind === "subscription") {
        unmapped.delete(product.id);
        if (!linked || product.type !== "subscription" || product.subscription?.duration !== "P1M")
          throw new Error("Check RevenueCat entitlement, type and duration: " + id);
      } else if (
        linked ||
        !(product.type === "consumable" || (product.type === "one_time" && product.one_time?.is_consumable))
      ) {
        throw new Error("Expected a consumable without paid access: " + id);
      }
    }
  }
  if (unmapped.size) throw new Error("Unmapped RevenueCat entitlement products: " + [...unmapped].join(", "));
}

export async function verifyCatalog(settings: Record<string, unknown>, request: Get = fetch) {
  const providers: Provider[] = [];
  if (settings.stripe) providers.push("stripe");
  if (settings.revenuecat) providers.push("revenuecat");
  const mobile = z.object({ entitlement: z.string().optional() }).optional().parse(settings.revenuecat);
  const c = catalog(settings.billing, providers, mobile?.entitlement);
  const count = c.stripe.entries.length + c.revenuecat.entries.length;
  if (c.providers.includes("stripe")) await stripe(c, settings.stripe, request);
  if (c.providers.includes("revenuecat")) await revenuecat(c, settings.revenuecat, request);
  return count;
}

/* Bun loads TOML as any. Optionally emit just the validated catalog shape for TypeScript. */
if (import.meta.main) {
  const path = Bun.argv[2] ?? "billing.toml";
  try {
    if (!path.endsWith(".toml")) throw new Error("Expected a billing.toml file");
    const billing = Bun.TOML.parse(await Bun.file(path).text());
    const env = process.env;
    const stripe = env.STRIPE_SECRET_KEY && {
      secret_key: env.STRIPE_SECRET_KEY,
      livemode: z.enum(["test", "live"]).parse(env.BILLING_MODE) === "live",
    };
    const revenuecat = env.REVENUECAT_PROJECT_ID && {
      project_id: env.REVENUECAT_PROJECT_ID,
      verification_key: env.REVENUECAT_VERIFICATION_KEY,
      entitlement: env.REVENUECAT_ENTITLEMENT,
    };
    const count = await verifyCatalog({ billing, stripe, revenuecat });
    console.log("Verified " + count + " billing IDs");
    if (Bun.argv.includes("--types")) {
      const file = path.slice(0, -5) + ".d.toml.ts";
      await Bun.write(
        file,
        "declare const catalog: " + JSON.stringify(billing, null, 2) + ";\nexport default catalog;\n",
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Billing verification failed");
    process.exitCode = 1;
  }
}
