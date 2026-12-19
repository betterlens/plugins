import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import type { Catalog } from "./catalog.js";
import { CreditError, identifier } from "./credits/schema.js";
import type { Ownership, Platform } from "./subscriptions/ownership.js";

export interface BillingAccount extends Ownership {
  plan: string;
  planRevision: string | null;
  checkoutId: string | null;
  checkoutPlatform: Platform | "license" | null;
  checkoutExpiresAt: Date | null;
  stripeCustomerId: string | null;
  stripeCheckoutSessionId: string | null;
}

/* Each app stores only the fields its catalog uses. */
export function accountSchema({ names, hasSubscriptions, licenseNames, providers }: Catalog<string>) {
  const stripe = providers.includes("stripe");
  const locked = hasSubscriptions || licenseNames.length > 0;
  if (!stripe && !locked) return;
  const text = { type: "string", required: false } as const;
  const date = { type: "date", required: false } as const;
  const unique = { ...text, unique: true } as const;
  return {
    billingAccounts: {
      ...(hasSubscriptions && {
        indexes: [{ fields: ["plan", "userId"] }, { fields: ["planExpiresAt"] }],
      }),
      fields: {
        userId: {
          type: "string",
          required: true,
          unique: true,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
        ...(hasSubscriptions && {
          plan: { type: names, required: true, defaultValue: "free" },
          planExpiresAt: date,
          subscriptionSource: { type: ["web", "ios", "android"] as Platform[], required: false },
          subscriptionId: text,
          subscriptionConflict: text,
          planRevision: text,
        }),
        ...(locked && { checkoutId: text, checkoutPlatform: text, checkoutExpiresAt: date }),
        ...(stripe && { stripeCustomerId: unique }),
        ...(stripe && locked && { stripeCheckoutSessionId: unique }),
      },
    },
  } satisfies BetterAuthPlugin["schema"];
}

export function accountKey(userId: string) {
  return [{ field: "userId", value: identifier(userId) }];
}

/* Create on first billing operation. Session reads never need to create an account. */
export async function ensureAccount(db: DBAdapter, userId: string) {
  const where = accountKey(userId);
  const find = () => db.findOne<BillingAccount>({ model: "billingAccounts", where });
  const existing = await find();
  if (existing) return existing;
  const owner = await db.findOne({ model: "user", where: [{ field: "id", value: userId }], select: ["id"] });
  if (!owner) throw new CreditError("UNKNOWN_USER");
  try {
    return await db.create<{ userId: string }, BillingAccount>({
      model: "billingAccounts",
      data: { userId },
    });
  } catch (error) {
    // A concurrent first checkout or webhook may have won the unique userId.
    const concurrent = await find();
    if (concurrent) return concurrent;
    throw error;
  }
}
