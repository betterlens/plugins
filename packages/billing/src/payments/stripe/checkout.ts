import type { Names, Plan, Settings } from "../../catalog.js";
import type { DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { z } from "zod";
import type { BillingProvider } from "../checkout.js";
import { accountKey, ensureAccount } from "../../accounts.js";
import type { StripeOptions } from "./index.js";
import { recoverLicense } from "./payments.js";
import { customerFor, stripeId } from "./subscription.js";

export function webSession<P extends string>(options: StripeOptions<P>): BillingProvider["webSession"] {
  const { client, live } = options;
  return async (account, resumePrice) => {
    const sessionId = account.stripeCheckoutSessionId!;
    const license = account.checkoutPlatform === "license";
    const session = await client.checkout.sessions.retrieve(sessionId, {
      expand: license ? ["line_items", "payment_intent.latest_charge"] : ["line_items"],
    });
    if (
      session.livemode !== live ||
      session.mode !== (license ? "payment" : "subscription") ||
      session.id !== sessionId
    )
      throw new Error("Unexpected Stripe Checkout session");
    if (session.status === "expired") return "closed";
    if (session.status === "complete") {
      if (license) {
        if (session.payment_status !== "paid") return "complete";
        await recoverLicense(options, session, account.stripeCustomerId);
        return "closed";
      }
      const id = stripeId(session.subscription);
      if (id) {
        const subscription = await client.subscriptions.retrieve(id);
        if (subscription.status === "canceled" || subscription.status === "incomplete_expired")
          return "closed";
      }
      return "complete";
    }
    if (session.status !== "open") throw new Error("Missing Stripe session status");
    if (resumePrice) {
      if (session.line_items?.data[0]?.price?.id !== resumePrice) return "different";
      if (!session.url) throw new Error("Missing Stripe Checkout URL");
      return { url: session.url };
    }
    const expired = await client.checkout.sessions.expire(sessionId);
    if (expired.status !== "expired") throw new Error("Could not expire Stripe Checkout");
    return "closed";
  };
}

export function checkout<C extends Settings>({
  client,
  catalog,
  checkout,
  licenses,
  live,
  returnUrl,
}: StripeOptions<Plan<C>>) {
  const offer = <K extends keyof Settings>() =>
    z.custom<Names<C, K>>((name) => typeof name === "string" && name.length > 0);
  const purchase = z.union([
    z.strictObject({ subscription: offer<"subscriptions">() }),
    z.strictObject({ pack: offer<"packs">(), quantity: z.int().positive().optional() }),
    z.strictObject({ license: offer<"licenses">(), renew: z.iso.datetime().optional() }),
  ]);

  async function getOrCreateCustomer(db: DBAdapter, user: { id: string; email: string }) {
    const account = await ensureAccount(db, user.id);
    if (account.stripeCustomerId) return account.stripeCustomerId;
    const customer = await client.customers.create(
      { email: user.email, metadata: { userId: user.id } },
      { idempotencyKey: "betterlens-customer:" + user.id },
    );
    if (customer.livemode !== live) throw new Error("Unexpected Stripe environment");
    const linkedNow = await db.updateMany({
      model: "billingAccounts",
      where: [...accountKey(user.id), { field: "stripeCustomerId", value: null }],
      update: { stripeCustomerId: customer.id },
    });
    if (linkedNow === 1) return customer.id;
    const concurrent = await customerFor(db, user.id);
    if (!concurrent) throw new Error("Could not link Stripe customer");
    return concurrent;
  }

  return {
    stripeCheckout: createAuthEndpoint(
      "/stripe/checkout",
      { method: "POST", body: purchase, use: [sensitiveSessionMiddleware] },
      async (ctx) => {
        const input = ctx.body;
        const kind = "subscription" in input ? "subscription" : "pack" in input ? "pack" : "license";
        const name =
          "subscription" in input ? input.subscription : "pack" in input ? input.pack : input.license;
        const offer = catalog.stripe.entries.find((e) => e.name === name && e.kind === kind);
        if (!offer) throw new APIError("BAD_REQUEST", { message: "Unknown billing product" });
        const user = ctx.context.session.user;
        const attempt =
          "license" in input
            ? await checkout.begin(user.id, "license", offer.price, () =>
                licenses!.checkPurchase(user.id, input.license, input.renew),
              )
            : "subscription" in input
              ? await checkout.begin(user.id, "web", offer.price)
              : null;
        if (attempt && "url" in attempt) return ctx.json({ url: attempt.url });
        const cancel = new URL(returnUrl);
        if (attempt) cancel.searchParams.set("cancelCheckout", attempt.id);
        try {
          const customer = await getOrCreateCustomer(ctx.context.adapter, user);
          const session = await client.checkout.sessions.create(
            {
              customer,
              mode: kind === "subscription" ? "subscription" : "payment",
              line_items: [{ price: offer.price, quantity: "pack" in input ? (input.quantity ?? 1) : 1 }],
              success_url: returnUrl,
              cancel_url: attempt ? cancel.href : returnUrl,
            },
            attempt ? { idempotencyKey: "betterlens-checkout:" + attempt.id } : undefined,
          );
          if (!session.url || session.livemode !== live) throw new Error("Invalid Stripe Checkout session");
          if (attempt && (await checkout.link(user.id, attempt.id, session.id, kind === "license")) !== 1) {
            await client.checkout.sessions.expire(session.id);
            throw new APIError("CONFLICT");
          }
          return ctx.json({ url: session.url });
        } catch (error) {
          if (attempt) await checkout.cancel(user.id, attempt.id);
          if (error instanceof APIError) throw error;
          ctx.context.logger.error("Stripe Checkout failed", error);
          throw new APIError("SERVICE_UNAVAILABLE", { message: "Could not start Stripe Checkout" });
        }
      },
    ),
    stripePortal: createAuthEndpoint(
      "/stripe/portal",
      { method: "POST", use: [sensitiveSessionMiddleware] },
      async (ctx) => {
        const customer = await customerFor(ctx.context.adapter, ctx.context.session.user.id);
        if (!customer) throw new APIError("NOT_FOUND", { message: "No Stripe customer" });
        const session = await client.billingPortal.sessions.create({ customer, return_url: returnUrl });
        if (session.livemode !== live) throw new Error("Unexpected Stripe environment");
        return ctx.json({ url: session.url });
      },
    ),
  };
}
