import type { BetterAuthPlugin, DBAdapter, InternalLogger } from "better-auth";
import { APIError } from "better-auth/api";
import type { Provider } from "../catalog.js";
import { CreditError } from "../credits/schema.js";

/* One row per authenticated delivery, including retries of the same event. */
const text = { type: "string", required: true } as const;
const optional = { type: "string", required: false } as const;
const date = { type: "date", required: true } as const;
const retention = 90 * 86_400_000;

export const webhookSchema = {
  billingWebhookEvents: {
    fields: {
      provider: text,
      eventId: optional,
      eventType: text,
      userId: { ...optional, references: { model: "user", field: "id", onDelete: "set null" } },
      environment: optional,
      status: text,
      payload: { type: "json", required: true },
      error: optional,
      receivedAt: date,
      processedAt: date,
    },
    indexes: [{ fields: ["receivedAt"] }, { fields: ["provider", "eventId"] }, { fields: ["userId"] }],
  },
} satisfies BetterAuthPlugin["schema"];

interface Delivery {
  provider: Provider;
  eventId?: string;
  eventType: string;
  environment?: string;
  userId?: string;
  customer?: string;
  payload: Record<string, string | number | undefined>;
}

export type Outcome = void | string | { ignored: boolean; reason?: string };

/* Never store request headers, raw provider objects or exception messages. */
export async function trackWebhook(
  ctx: { adapter: DBAdapter; logger: InternalLogger },
  now: () => Date,
  delivery: Delivery,
  handle: () => Promise<Outcome>,
) {
  const receivedAt = now();
  let status = "failed";
  let error: string | undefined;
  try {
    const result = await handle();
    const reason =
      typeof result === "string" ? result : result?.ignored && (result.reason ?? "duplicate_payment");
    if (reason) delivery.payload.reason = reason;
    status = reason ? "ignored" : "processed";
    return status === "ignored" ? { ignored: true } : { success: true };
  } catch (cause) {
    if (cause instanceof CreditError) error = cause.code;
    else if (cause instanceof APIError) error = String(cause.status);
    else error = "SYNC_FAILED";
    throw cause;
  } finally {
    // Logging is independent of payment transactions and must not trigger provider retries.
    try {
      const { adapter } = ctx;
      const { customer, ...event } = delivery;
      if (customer) {
        const owner = await adapter.findOne<{ userId: string }>({
          model: "billingAccounts",
          where: [{ field: "stripeCustomerId", value: customer }],
          select: ["userId"],
        });
        event.userId = owner?.userId;
      } else if (event.userId) {
        // A failed or delayed delivery may refer to a deleted account.
        const user = await adapter.findOne<{ id: string }>({
          model: "user",
          where: [{ field: "id", value: event.userId }],
          select: ["id"],
        });
        event.userId = user?.id;
      }
      const model = "billingWebhookEvents";
      await adapter.create({ model, data: { ...event, status, error, receivedAt, processedAt: now() } });
      const stale = await adapter.findMany<{ id: string }>({
        model,
        select: ["id"],
        where: [{ field: "receivedAt", operator: "lt", value: new Date(+receivedAt - retention) }],
        limit: 100,
      });
      if (stale.length)
        await adapter.deleteMany({
          model,
          where: [{ field: "id", operator: "in", value: stale.map((row) => row.id) }],
        });
    } catch {
      ctx.logger.warn("Billing webhook audit failed", delivery.provider, delivery.eventId);
    }
  }
}
