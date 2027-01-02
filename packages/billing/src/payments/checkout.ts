import { currentPeriod } from "../subscriptions/periods.js";
import type { DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { z } from "zod";
import type { Provider } from "../catalog.js";
import { accountKey, ensureAccount, type BillingAccount as Account } from "../accounts.js";
import { providerFor, type Platform } from "../subscriptions/ownership.js";

const timeout = 5 * 60_000;
type Target = Platform | "license";

export interface BillingProvider {
  // A handoff may have already verified the other provider.
  refresh(userId: string, beforeCheckout?: boolean): Promise<Provider | undefined>;
  // Resume a matching open session, or close it before allowing a replacement.
  webSession?(
    account: Account,
    resumePrice?: string,
  ): Promise<{ url: string } | "closed" | "complete" | "different">;
}

export type Providers = Partial<Record<Provider, BillingProvider>>;

function blocked(account: Account) {
  return new APIError("CONFLICT", {
    code: "CHECKOUT_IN_PROGRESS",
    message: "A checkout is in progress",
    platform: account.checkoutPlatform,
    expiresAt: account.checkoutExpiresAt?.toISOString() ?? null,
  });
}

export function existingSubscription(platform: Platform, active = false) {
  return new APIError("CONFLICT", {
    code: active ? "ALREADY_SUBSCRIBED" : "EXISTING_SUBSCRIPTION",
    message: "Manage the existing subscription",
    platform,
  });
}

/*
 * Each account has one checkout attempt across platforms. A conditional update
 * reserves the attempt before provider verification, outside any open transaction.
 */
export function checkouts(database: () => DBAdapter, now: () => Date, providers: Providers) {
  function cleared() {
    return {
      checkoutId: null,
      checkoutPlatform: null,
      checkoutExpiresAt: null,
      ...(providers.stripe && { stripeCheckoutSessionId: null }),
    };
  }
  async function load(userId: string) {
    const account = await database().findOne<Account>({
      model: "billingAccounts",
      where: accountKey(userId),
    });
    if (!account) throw new APIError("NOT_FOUND");
    return account;
  }

  function clear(userId: string, id: string) {
    return database().updateMany({
      model: "billingAccounts",
      where: [...accountKey(userId), { field: "checkoutId", value: id }],
      update: cleared(),
    });
  }

  async function assertFree(account: Account) {
    if (account.subscriptionSource && (await currentPeriod(database(), account.userId, now())))
      throw existingSubscription(account.subscriptionSource, true);
    if (!account.subscriptionSource && account.subscriptionConflict)
      throw new APIError("CONFLICT", {
        code: "SUBSCRIPTION_CONFLICT",
        platform: account.subscriptionConflict,
        message: "Resolve the subscription conflict before checkout",
      });
  }

  async function refreshAll(userId: string, checking = false) {
    // Verify the owner first so a different provider cannot replace an unverified renewal.
    const account = await ensureAccount(database(), userId);
    const source = account.subscriptionSource ?? account.subscriptionConflict;
    const owner = source && providers[providerFor(source)];
    const ordered = new Set([owner, ...Object.values(providers)]);
    let failure: unknown;
    for (const provider of ordered) {
      if (!provider) continue;
      try {
        const alsoVerified = await provider.refresh(userId, checking);
        if (alsoVerified) ordered.delete(providers[alsoVerified]);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure instanceof APIError) throw failure;
    if (failure) throw new APIError("SERVICE_UNAVAILABLE", { message: "Could not verify subscription" });
  }

  async function verify(userId: string, id: string, license: boolean) {
    if (!license) await refreshAll(userId, true);
    const latest = await load(userId);
    if (!license) await assertFree(latest);
    if (latest.checkoutId !== id || !latest.checkoutExpiresAt || latest.checkoutExpiresAt <= now())
      throw blocked(latest);
  }

  async function webSession(account: Account, price?: string) {
    try {
      if (!providers.stripe?.webSession) throw new Error("Missing Stripe provider");
      return await providers.stripe.webSession(account, price);
    } catch {
      throw new APIError("SERVICE_UNAVAILABLE", { message: "Could not verify Stripe Checkout" });
    }
  }

  /*
   * A Stripe link can appear during the provider lookup. Check again after the plan
   * commits and keep the link until Stripe confirms closure so the webhook can retry.
   */
  async function onActivation(userId: string, source: Platform, conflict?: Platform) {
    const account = await load(userId);
    if (!account.checkoutId) return;
    if (account.checkoutPlatform === "web") {
      if (account.stripeCheckoutSessionId) {
        const status = await webSession(account);
        if (status === "complete" && source !== "web") return;
      }
    } else if (account.checkoutPlatform !== source && account.checkoutPlatform !== conflict) return;
    await clear(userId, account.checkoutId);
  }

  async function retireWeb(userId: string, account: Account, resumePrice?: string) {
    const result = await webSession(account, resumePrice);
    if (result === "different") throw blocked(account);
    if (result === "complete") {
      if (account.checkoutPlatform === "license") {
        await clear(userId, account.checkoutId!);
        throw new APIError("CONFLICT", {
          code: "LICENSE_CHECKOUT_COMPLETED",
          message: "Checkout completed. Reload your licenses before starting another purchase.",
        });
      }
      await providers.stripe!.refresh(userId);
      await assertFree(await load(userId));
      throw existingSubscription("web");
    }
    if (result !== "closed") {
      await verify(userId, account.checkoutId!, account.checkoutPlatform === "license");
      return result;
    }
    await clear(userId, account.checkoutId!);
  }

  async function cancel(userId: string, id: string) {
    const account = await load(userId);
    if (account.checkoutId !== id) return;
    if (account.stripeCheckoutSessionId) await retireWeb(userId, account);
    else await clear(userId, id);
  }

  async function begin(userId: string, platform: Target, price?: string) {
    const license = platform === "license";
    if (!providers[platform === "license" ? "stripe" : providerFor(platform)])
      throw new APIError("BAD_REQUEST");
    let account = await ensureAccount(database(), userId);
    if (!license) await assertFree(account);

    if (account.checkoutId) {
      const waiting = account.checkoutExpiresAt && account.checkoutExpiresAt > now();
      const resume = waiting && platform === account.checkoutPlatform ? price : undefined;
      if (waiting && !(resume && account.stripeCheckoutSessionId)) throw blocked(account);
      if (account.stripeCheckoutSessionId) {
        const session = await retireWeb(userId, account, resume);
        if (session) return session;
        // The expiry webhook may have cleared the attempt before Stripe answered.
        account = await load(userId);
        if (!license) await assertFree(account);
        if (account.checkoutId) throw blocked(account);
      }
    }

    // One conditional write elects the winner. Never hold a database lock during provider calls.
    const id = crypto.randomUUID();
    const expiresAt = new Date(+now() + timeout);
    const changed = await database().updateMany({
      model: "billingAccounts",
      where: [
        ...accountKey(userId),
        ...(license ? [] : [{ field: "planRevision", value: account.planRevision ?? null }]),
        { field: "checkoutId", value: account.checkoutId ?? null },
      ],
      update: {
        ...cleared(),
        checkoutId: id,
        checkoutPlatform: platform,
        checkoutExpiresAt: expiresAt,
      },
    });
    if (changed !== 1) {
      const latest = await load(userId);
      if (!license) await assertFree(latest);
      throw blocked(latest);
    }

    try {
      await verify(userId, id, license);
      return { id, platform, expiresAt } as const;
    } catch (error) {
      await clear(userId, id);
      throw error;
    }
  }

  const post = { method: "POST" as const, use: [sensitiveSessionMiddleware] };
  const endpoints = {
    beginCheckout: createAuthEndpoint(
      "/billing/begin-checkout",
      {
        ...post,
        body: z.strictObject({ platform: z.enum(["ios", "android"]) }),
      },
      async (ctx) => ctx.json(await begin(ctx.context.session.user.id, ctx.body.platform)),
    ),
    refreshSubscription: createAuthEndpoint("/billing/refresh-subscription", post, async (ctx) => {
      const userId = ctx.context.session.user.id;
      await refreshAll(userId);
      return ctx.json({ success: true });
    }),
  };
  return {
    begin,
    cancel,
    onActivation,
    cancelCheckout: createAuthEndpoint(
      "/billing/cancel-checkout",
      { ...post, body: z.strictObject({ id: z.uuid() }) },
      async (ctx) => {
        await cancel(ctx.context.session.user.id, ctx.body.id);
        return ctx.json({ success: true });
      },
    ),

    endpoints,
    // A provider can confirm a purchase while Stripe is creating its hosted page.
    link: (userId: string, id: string, sessionId: string, license: boolean) =>
      database().updateMany({
        model: "billingAccounts",
        where: [
          ...accountKey(userId),
          { field: "checkoutId", value: id },
          ...(license
            ? []
            : [
                { field: "subscriptionSource", value: null },
                { field: "subscriptionConflict", value: null },
              ]),
          { field: "checkoutExpiresAt", operator: "gt", value: now() },
        ],
        update: { stripeCheckoutSessionId: sessionId },
      }),
    closeWeb: (sessionId: string) =>
      database().updateMany({
        model: "billingAccounts",
        where: [{ field: "stripeCheckoutSessionId", value: sessionId }],
        update: cleared(),
      }),
  };
}
