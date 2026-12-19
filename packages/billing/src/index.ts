import type { BetterAuthPlugin } from "better-auth";
import { credits, type CreditOptions, type Credits } from "./credits/index.js";
import { assertTransactional } from "./credits/balance.js";
import { schema } from "./credits/schema.js";
import { configure, type BillingOptions } from "./plugin.js";
import type { Licenses } from "./licenses/index.js";
import type { SigningOptions } from "./licenses/signature.js";
import type { Settings, StripeOffer } from "./catalog.js";

export {
  CreditError,
  type CreditBalance,
  type CreditReceipt,
  type Period,
  type Refund,
} from "./credits/index.js";
export { verifyLicense, type License, type SigningOptions } from "./licenses/signature.js";
export type { CreditOptions, BillingOptions, Settings as BillingCatalog };

type CreditsOnly = { credits: CreditOptions; catalog?: never; providers?: never; licenses?: never };

function standalone(options: CreditOptions) {
  const wallet = credits(options);
  const plugin = {
    id: "betterlens-billing" as const,
    schema,
    endpoints: wallet.endpoints,
    init(ctx) {
      assertTransactional(ctx.adapter);
      wallet.bind(ctx.adapter);
    },
  } satisfies BetterAuthPlugin;
  return { ...plugin, billingViews: { credits: wallet.project }, credits: wallet.commands };
}

// Each enabled provider needs a mapping on every compatible offer.
type Mobile = { ios: string; android: string };
type Offers<Prices> = {
  subscriptions?: Record<string, Prices & { credits: number }>;
  packs?: Record<string, Prices & { credits: number }>;
};
type Providers = Required<BillingOptions["providers"]>;
type Channels =
  | {
      providers: { stripe: Providers["stripe"]; revenuecat?: never };
      catalog: Offers<{ stripe: StripeOffer; revenuecat?: never }>;
    }
  | {
      providers: { revenuecat: Providers["revenuecat"]; stripe?: never };
      catalog: Offers<{ revenuecat: Mobile; stripe?: never }> & { licenses?: never };
    }
  | { providers: Providers; catalog: Offers<{ stripe: StripeOffer; revenuecat: Mobile }> };

/* Match the SDK to the routes actually registered for this catalog. */
type WithPlans = { subscriptions: unknown };
type WithLicenses = { licenses: unknown };
type SubscriptionsOn<Provider extends string> = { catalog: WithPlans; providers: Record<Provider, unknown> };

type WalletEnabled<C> = C extends { packs: unknown }
  ? true
  : C extends { subscriptions: Record<string, { credits: infer N extends number }> }
    ? number extends N
      ? boolean
      : [N] extends [0]
        ? false
        : true
    : false;

type Routes<O extends BillingOptions, C = O["catalog"]> =
  | (C extends WithPlans ? "getSubscription" | "refreshSubscription" : never)
  | (C extends WithPlans | WithLicenses ? "cancelCheckout" : never)
  | (O extends SubscriptionsOn<"revenuecat"> ? "beginCheckout" : never)
  | (C extends WithLicenses ? "getLicense" : never)
  | (O extends { licenses: SigningOptions } ? "licenseCertificate" : never)
  | (WalletEnabled<C> extends true ? keyof Credits["endpoints"] : never)
  | (O["providers"] extends { stripe: unknown } ? "stripeCheckout" | "stripePortal" | "stripeWebhook" : never)
  | (O["providers"] extends { revenuecat: unknown } ? "revenueCatWebhook" : never);

type Wallet<Enabled extends boolean> = Enabled extends true ? Credits["commands"] : undefined;
type LicenseCommands = Licenses["commands"];
type Plugin<O extends BillingOptions> = ReturnType<typeof configure<O["catalog"]>>["plugin"];

type BillingPlugin<O extends BillingOptions, P extends Plugin<O> = Plugin<O>> = Pick<
  P,
  "id" | "schema" | "init" | "billingViews"
> & {
  endpoints: Pick<Required<P["endpoints"]>, Routes<O>>;
  subscriptions: O["catalog"] extends WithPlans ? NonNullable<P["subscriptions"]> : undefined;
  claims: O["catalog"] extends WithPlans ? NonNullable<P["claims"]> : undefined;
  credits: Wallet<WalletEnabled<O["catalog"]>>;
  licenses: O["catalog"] extends WithLicenses
    ? O extends { licenses: SigningOptions }
      ? Required<LicenseCommands>
      : Pick<LicenseCommands, "get">
    : undefined;
  stripe: O extends SubscriptionsOn<"stripe"> ? NonNullable<P["stripe"]> : undefined;
  revenuecat: O extends SubscriptionsOn<"revenuecat"> ? NonNullable<P["revenuecat"]> : undefined;
};

export function billing(options: CreditsOnly): ReturnType<typeof standalone>;
export function billing<const O extends BillingOptions>(options: O & Channels): BillingPlugin<O>;
export function billing<const C extends Settings>(options: CreditsOnly | BillingOptions<C>) {
  if (Object.keys(options).some((key) => !["catalog", "providers", "credits", "licenses"].includes(key)))
    throw new Error("Unknown billing option");
  if (options.providers !== undefined) return configure(options).plugin;
  if (!options.credits || options.catalog || options.licenses) throw new Error("Missing billing catalog");
  return standalone(options.credits);
}
