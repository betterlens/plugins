import { trackWebhook, type Outcome } from "../events.js";
import { storeKey } from "../../catalog.js";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { z } from "zod";
import { checkToken, requireToken } from "../../token.js";
import { CreditError } from "../../credits/schema.js";
import type { PlanSnapshot } from "../../subscriptions/index.js";
import { productPlan, transactionId, type Purchase, type RevenueCatOptions } from "./subscription.js";

const payload = z.object({
  event: z.object({
    id: z.string().optional(),
    type: z.string(),
    environment: z.string().optional(),
    app_user_id: z.string().optional(),
    original_app_user_id: z.string().optional(),
    aliases: z.array(z.string()).nullish(),
    transferred_from: z.array(z.string()).optional(),
    transferred_to: z.array(z.string()).optional(),
    product_id: z.string().optional(),
    store: z.string().optional(),
    transaction_id: z.string().min(1).nullish(),
    purchased_at_ms: z.int().positive().optional(),
    expiration_at_ms: z.int().positive().nullish(),
    is_family_share: z.boolean().nullish(),
    event_timestamp_ms: z.int().positive().optional(),
    cancel_reason: z.string().nullish(),
    price: z.number().nullish(),
    price_in_purchased_currency: z.number().nullish(),
    quantity: z.int().positive().default(1),
  }),
});

type Event = z.output<typeof payload>["event"];

/*
 * Resolve the event to a local account before applying a purchase.
 * Transfers refresh both accounts and leave credit receipts with their owner.
 */
export function webhook<P extends string>(
  options: RevenueCatOptions<P>,
  lookup: (
    userId: string,
    purchase?: Purchase<P>,
    testEvent?: boolean,
  ) => (currentId: string | null, active: boolean) => Promise<PlanSnapshot<P> | null>,
) {
  checkToken(options.webhookToken);
  const { subscriptions, wallet, userPrefix = "" } = options;
  const { products, topUps } = options.catalog.revenuecat;
  function localIds(ids: (string | undefined)[]) {
    const users = new Set<string>();
    for (const id of ids) {
      if (!id?.startsWith(userPrefix) || id.startsWith("$RCAnonymousID:")) continue;
      const user = id.slice(userPrefix.length);
      if (user && !user.startsWith("$RCAnonymousID:")) users.add(user);
    }
    return [...users];
  }

  async function transfer(event: Event, testEvent: boolean): Promise<Outcome> {
    if (!subscriptions) return "subscriptions_disabled";
    if (!event.transferred_from || !event.transferred_to) throw new APIError("BAD_REQUEST");
    const ids = localIds([...event.transferred_from, ...event.transferred_to]);
    if (!ids.length) return "no_local_user";
    for (const id of ids) {
      try {
        await subscriptions.sync(id, "revenuecat", lookup(id, undefined, testEvent));
      } catch (error) {
        // A transfer can include aliases of deleted users.
        if (!(error instanceof CreditError && error.code === "UNKNOWN_USER")) throw error;
      }
    }
  }

  async function handle(userId: string, event: Event, testEvent: boolean): Promise<Outcome> {
    const product = event.product_id;
    const pack = product && event.store ? topUps[storeKey(event.store, product)] : undefined;
    if (testEvent && pack) return "test_purchase";
    const plan = product && event.store ? productPlan(products, event.store, product) : undefined;
    const price = event.price ?? event.price_in_purchased_currency;
    const reference =
      event.transaction_id && event.store
        ? transactionId(options.environment, event.store, event.transaction_id)
        : undefined;
    const sync = (purchase?: Purchase<P>) =>
      subscriptions
        ? subscriptions.sync(userId, "revenuecat", lookup(userId, purchase, testEvent), {
            expiredAt:
              event.type === "EXPIRATION" && event.expiration_at_ms
                ? new Date(event.expiration_at_ms)
                : undefined,
          })
        : "subscriptions_disabled";

    switch (event.type) {
      // Paid subscriptions can fund the matching period. The subscriber determines access.
      case "INITIAL_PURCHASE":
      case "RENEWAL":
        if (testEvent || !reference || !price || price < 0 || event.is_family_share || (product && !plan))
          return sync();
        return sync({
          id: reference,
          plan,
          renewal: event.type === "RENEWAL",
          store: event.store!.toLowerCase(),
          starts: event.purchased_at_ms,
          expires: event.expiration_at_ms ?? undefined,
        });

      // Packs never change subscription access.
      case "NON_RENEWING_PURCHASE": {
        if (!pack || price === 0) return pack ? "free_pack" : "unmapped_pack";
        const purchasedAt = event.purchased_at_ms ?? event.event_timestamp_ms;
        if (price == null) throw new Error("Unconfirmed RevenueCat pack price for " + reference);
        if (!reference || !purchasedAt || price < 0 || !Number.isSafeInteger(pack.credits * event.quantity))
          throw new APIError("BAD_REQUEST");
        const result = await wallet!.commands.purchase(userId, reference, pack.credits * event.quantity, {
          productId: pack.name,
          quantity: event.quantity,
          purchasedAt: new Date(purchasedAt),
        });
        return { ignored: !result.applied };
      }

      // Ordinary cancellation only updates access. Refunds affect the original receipt.
      case "CANCELLATION":
      case "REFUND_REVERSED": {
        const reversed = event.type === "REFUND_REVERSED";
        const refunded = event.cancel_reason === "CUSTOMER_SUPPORT" || (price ?? 0) < 0;
        if (testEvent || !wallet || (!refunded && !reversed)) return sync();
        if (!reference || !event.event_timestamp_ms) throw new APIError("BAD_REQUEST");
        const refund = {
          reference,
          refundAmount: reversed ? 0 : 1,
          paymentAmount: 1,
          adjustedAt: event.event_timestamp_ms,
          existingOnly: !pack && !(plan && !!subscriptions?.hasCredits(plan)),
        };
        if (pack || !subscriptions) return wallet.refundReceipt(userId, refund);
        return subscriptions.sync(userId, "revenuecat", lookup(userId), { refund });
      }

      case "EXPIRATION":
      case "BILLING_ISSUE":
      case "PRODUCT_CHANGE":
      case "UNCANCELLATION":
      case "SUBSCRIPTION_PAUSED":
      case "SUBSCRIPTION_EXTENDED":
      case "TEMPORARY_ENTITLEMENT_GRANT":
        return sync();
      default:
        return "unsupported_event";
    }
  }

  return createAuthEndpoint("/revenuecat/webhook", { method: "POST", body: z.unknown() }, async (ctx) => {
    requireToken(ctx.headers, options.webhookToken);
    const parsed = payload.safeParse(ctx.body);
    if (!parsed.success) {
      return trackWebhook(
        ctx.context,
        options.now,
        { provider: "revenuecat", eventType: "INVALID", payload: {} },
        async () => {
          throw new APIError("BAD_REQUEST");
        },
      );
    }
    const { event } = parsed.data;
    const transferEvent = event.type === "TRANSFER";
    const testEvent =
      options.environment === "PRODUCTION" && event.environment === "SANDBOX" && event.store === "APP_STORE";
    const accepted =
      event.type !== "TEST" &&
      (event.environment === options.environment ||
        (transferEvent && event.environment === undefined) ||
        testEvent);
    const ids =
      accepted && !transferEvent
        ? localIds([event.app_user_id, event.original_app_user_id, ...(event.aliases ?? [])])
        : [];
    const delivery = {
      provider: "revenuecat" as const,
      eventId: event.id,
      eventType: event.type,
      environment: event.environment,
      payload: {
        store: event.store,
        product_id: event.product_id,
        transaction_id: event.transaction_id ?? undefined,
        purchased_at_ms: event.purchased_at_ms,
        expiration_at_ms: event.expiration_at_ms ?? undefined,
        event_timestamp_ms: event.event_timestamp_ms,
        cancel_reason: event.cancel_reason ?? undefined,
      },
      userId: ids.length === 1 ? ids[0] : undefined,
    };
    try {
      const result = await trackWebhook(ctx.context, options.now, delivery, async () => {
        if (!accepted) return event.type === "TEST" ? "test_delivery" : "other_environment";
        if (transferEvent) return transfer(event, testEvent);
        if (!ids[0]) return "no_local_user";
        if (ids.length > 1) throw new APIError("CONFLICT", { message: "Ambiguous RevenueCat aliases" });
        return handle(ids[0], event, testEvent);
      });
      return ctx.json(result);
    } catch (error) {
      if (error instanceof APIError) throw error;
      ctx.context.logger.error("RevenueCat sync failed", error);
      throw new APIError("SERVICE_UNAVAILABLE", { message: "Could not sync subscription" });
    }
  });
}
