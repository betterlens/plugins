import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import { accountSchema } from "./accounts.js";
import { catalog, type Catalog, type Plan, type Provider, type Settings } from "./catalog.js";
import { credits, type CreditOptions, type Credits } from "./credits/index.js";
import { assertTransactional } from "./credits/balance.js";
import { schema } from "./credits/schema.js";
import { licenseSchema, licenses, type Licenses } from "./licenses/index.js";
import type { SigningOptions } from "./licenses/signature.js";
import { plans, type PlanSync, type RegisteredProviders } from "./subscriptions/index.js";
import { checkouts } from "./payments/checkout.js";
import { revenuecat } from "./payments/revenuecat/index.js";
import type { RevenueCatConfig } from "./payments/revenuecat/subscription.js";
import { stripe } from "./payments/stripe/index.js";

export interface Services<P extends string> {
  now(): Date;
  database(): DBAdapter;
  catalog: Catalog<P>;
  checkout: ReturnType<typeof checkouts>;
  wallet?: Credits;
  licenses?: Licenses;
  subscriptions?: PlanSync<P>;
}

// Keep the optional Stripe dependency out of declarations loaded by mobile-only apps.
export interface StripeConfig {
  client: { customers: object; checkout: object; subscriptions: object; webhooks: object };
  webhookSecret: string;
  livemode: boolean;
  allowPromotionCodes?: boolean;
  returnUrl: string;
}

export interface BillingOptions<C extends Settings = Settings> {
  catalog: C;
  providers: { stripe?: StripeConfig; revenuecat?: RevenueCatConfig };
  credits?: Omit<CreditOptions, "initialCredits">;
  licenses?: SigningOptions;
}

/* The catalog determines the schema and routes. A purchase never needs a dummy plan. */
export function configure<const C extends Settings>(options: BillingOptions<C>) {
  const { providers } = options;
  if (Object.values(providers).some((value) => !value)) throw new Error("Missing provider settings");
  const config = catalog<Plan<C>>(
    options.catalog,
    Object.keys(providers) as Provider[],
    providers.revenuecat?.entitlement,
  );
  const { hasSubscriptions, hasCredits, licenseNames } = config;
  const hasLicenses = licenseNames.length > 0;
  if (hasLicenses && !options.licenses) throw new Error("Licenses require certificate signing");
  if (options.licenses && !hasLicenses) throw new Error("Signing requires a license");
  if (options.credits && !hasCredits) throw new Error("No credit offers configured");
  if (options.credits && "initialCredits" in options.credits)
    throw new Error("Initial credits are only supported by a standalone wallet");
  const now = options.credits?.now ?? (() => new Date());
  let db: DBAdapter;
  function database() {
    if (!db) throw new Error("Initialize Better Auth before using billing");
    return db;
  }
  const registered: RegisteredProviders<Plan<C>> = {};
  const checkout = checkouts(database, now, registered);
  const wallet = hasCredits ? credits(options.credits) : undefined;
  const licensing = options.licenses && licenses(database, licenseNames, now, options.licenses);
  const subscriptions = hasSubscriptions ? plans(config, checkout, registered, now, wallet) : undefined;
  const services = { database, now, catalog: config, checkout, wallet, licenses: licensing, subscriptions };
  const web = providers.stripe && stripe<C>(providers.stripe, services);
  const mobile = providers.revenuecat && revenuecat(providers.revenuecat, services);
  if (web) registered.stripe = web;
  if (mobile) registered.revenuecat = mobile;
  const locked = hasSubscriptions || hasLicenses;

  const plugin = {
    id: "betterlens-billing" as const,
    schema: { ...accountSchema(config), ...(wallet && schema), ...(licensing && licenseSchema) },
    rateLimit: licensing?.rateLimit,
    endpoints: {
      ...(subscriptions && {
        getSubscription: subscriptions.getSubscription,
        refreshSubscription: checkout.endpoints.refreshSubscription,
        ...(mobile && { beginCheckout: checkout.endpoints.beginCheckout }),
      }),
      ...(locked && { cancelCheckout: checkout.cancelCheckout }),
      ...wallet?.endpoints,
      ...licensing?.endpoints,
      ...web?.endpoints,
      ...mobile?.endpoints,
    },
    init(ctx) {
      assertTransactional(ctx.adapter);
      if (db && db !== ctx.adapter) throw new Error("Create a billing instance per auth instance");
      db = ctx.adapter;
      licensing?.bind(ctx.secretConfig);
      subscriptions?.bind(db, ctx.logger);
      wallet?.bind(db);
    },
  } satisfies BetterAuthPlugin;
  const api = {
    ...plugin,
    billingViews: { subscription: subscriptions?.view, credits: wallet?.project, licenses: licensing?.view },
    subscriptions: subscriptions && { get: subscriptions.get },
    claims: subscriptions?.claims,
    credits: wallet?.commands,
    licenses: licensing?.commands,
    stripe: web && subscriptions && { refresh: web.refresh },
    revenuecat: mobile && subscriptions && { refresh: mobile.refresh },
  };
  return { plugin: api, sync: subscriptions?.sync };
}
