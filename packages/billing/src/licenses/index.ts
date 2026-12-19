import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { z } from "zod";
import { accountKey } from "../accounts.js";
import { identifier } from "../credits/schema.js";
import { signer, type License, type SigningOptions } from "./signature.js";

export const licenseSchema = {
  billingLicensePayments: {
    fields: {
      userId: {
        type: "string",
        required: false,
        references: { model: "user", field: "id", onDelete: "set null" },
      },
      reference: { type: "string", required: true, unique: true },
      license: { type: "string", required: true },
      paidAt: { type: "date", required: false },
      refunded: { type: "boolean", required: true },
      adjustedAt: { type: "date", required: false },
    },
    indexes: [{ fields: ["userId", "license", "paidAt"] }],
  },
} satisfies BetterAuthPlugin["schema"];

export interface Receipt {
  userId: string | null;
  license: string;
  paidAt: Date | null;
  refunded: boolean;
  adjustedAt: Date | null;
}

function nextYear(date: Date) {
  const end = new Date(date);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  if (end.getUTCMonth() !== date.getUTCMonth()) end.setUTCDate(0);
  return end;
}

/* A renewal extends the later of the previous expiry and the payment date.
 * Both the dashboard and the app use the same chronological calculation. */
function expirations(purchases: { license: string; paidAt: Date }[]) {
  const expiries = new Map<string, Date>();
  for (const { license, paidAt } of purchases) {
    const end = expiries.get(license);
    expiries.set(license, nextYear(end && end > paidAt ? end : paidAt));
  }
  return expiries;
}

export function licenses(
  database: () => DBAdapter,
  names: string[],
  now: () => Date,
  signing?: SigningOptions,
) {
  const sign = signing && signer(signing);

  /* One paid receipt adds a calendar year. Replaying a receipt never extends it.
   * Rebuild from the annual receipts so refunds can arrive before or after a payment. */
  async function active(userId: string, name?: string) {
    const at = now();
    const purchases = await database().findMany<{ license: string; paidAt: Date }>({
      model: "billingLicensePayments",
      select: ["license", "paidAt"],
      where: [
        { field: "userId", value: identifier(userId) },
        { field: "license", operator: "in", value: name ? [name] : names },
        { field: "refunded", value: false },
        { field: "paidAt", operator: "lte", value: at },
      ],
      sortBy: { field: "paidAt", direction: "asc" },
      limit: name ? Number.MAX_SAFE_INTEGER : 101,
    });
    // Avoid returning a partial expiry if a dashboard read hits its limit.
    if (!name && purchases.length > 100) throw new APIError("SERVICE_UNAVAILABLE");
    return [...expirations(purchases)]
      .filter(([, expiry]) => expiry > at)
      .map(([license, expiresAt]) => ({ license, expiresAt }));
  }

  function history(rows: Pick<Receipt, "license" | "paidAt" | "refunded">[]) {
    const at = now();
    const paid = rows.flatMap(({ license, paidAt, refunded }) =>
      paidAt && paidAt <= at && names.includes(license) ? [{ license, paidAt, refunded }] : [],
    );
    paid.sort((a, b) => +a.paidAt - +b.paidAt);
    const expiries = expirations(paid.filter((row) => !row.refunded));
    return [...new Set(paid.map((row) => row.license))].sort().map((license) => {
      const expiresAt = expiries.get(license) ?? null;
      const status = !expiresAt ? "refunded" : expiresAt > at ? "active" : "expired";
      return { license, expiresAt, status };
    });
  }

  async function get(userId: string, name?: string): Promise<License | null> {
    const license = name ?? (names.length === 1 ? names[0] : undefined);
    if (!license || !names.includes(license))
      throw new APIError("BAD_REQUEST", { message: "Unknown license" });
    const [current] = await active(userId, license);
    return current ? { userId, ...current } : null;
  }

  async function checkPurchase(userId: string, name: string, renew?: string) {
    const active = await get(userId, name);
    if (active?.expiresAt.toISOString() !== renew)
      throw new APIError("CONFLICT", {
        code: "LICENSE_CHANGED",
        message: "Check current license before renewing",
      });
  }

  /* Serialize on the account even when the refund precedes the payment. */
  async function record(
    userId: string,
    reference: string,
    name: string,
    change: { paidAt: Date } | { refunded: boolean; adjustedAt: Date },
  ) {
    await database().transaction(async (tx) => {
      const owner = await tx.update({
        model: "billingAccounts",
        where: accountKey(userId),
        update: { userId },
      });
      if (!owner) throw new Error("Missing license owner");
      const where = [{ field: "reference", value: reference }];
      const previous = await tx.findOne<Receipt>({ model: "billingLicensePayments", where });
      if (previous && (previous.userId !== userId || previous.license !== name))
        throw new Error("License receipt mismatch");
      if (!previous) {
        await tx.create({
          model: "billingLicensePayments",
          data: { userId, reference, license: name, refunded: false, ...change },
        });
      } else if (
        "paidAt" in change
          ? !previous.paidAt
          : !previous.adjustedAt || change.adjustedAt >= previous.adjustedAt
      ) {
        await tx.update({ model: "billingLicensePayments", where, update: change });
      }
    });
  }

  async function issue(userId: string, name?: string) {
    if (!sign) throw new APIError("NOT_FOUND");
    const license = await get(userId, name);
    if (!license) throw new APIError("NOT_FOUND", { message: "No active license" });
    return sign(license);
  }

  const read = {
    method: "GET" as const,
    metadata: { noStore: true },
    use: [sensitiveSessionMiddleware],
    query: z.strictObject({ license: z.string().optional() }).optional(),
  };
  return {
    record,
    view: { active, history },
    checkPurchase,
    commands: { get, ...(sign && { issue }) },
    endpoints: {
      getLicense: createAuthEndpoint("/licenses/get", read, async (ctx) =>
        ctx.json(await get(ctx.context.session.user.id, ctx.query?.license)),
      ),
      ...(sign && {
        licenseCertificate: createAuthEndpoint("/licenses/certificate", read, async (ctx) =>
          ctx.json({ token: await issue(ctx.context.session.user.id, ctx.query?.license) }),
        ),
      }),
    },
  };
}

export type Licenses = ReturnType<typeof licenses>;
