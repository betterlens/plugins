import { APIError } from "better-auth/api";
import { z } from "zod";
import { people } from "./activity.js";
import type { Reader, Where } from "./queries.js";

type Plan = {
  plan: string;
  subscriptionSource: string | null;
  planExpiresAt: Date | null;
};
type Credits = { periodCredits: number; permanentCredits: number; reservedCredits: number };
type Wallet = Credits & { periodExpiresAt: Date | null };
type Receipt = { license: string; paidAt: Date | null; refunded: boolean };

/* Billing owns the rules. Both the directory and the profile project the same stored fields. */
export interface BillingViews {
  subscription?: {
    project(row: Plan | null): Plan;
    active(): Where;
  };
  credits?: (row: Wallet) => Credits & { available: number };
  licenses?: {
    active(id: string): Promise<{ license: string; expiresAt: Date }[]>;
    history(rows: Receipt[]): { license: string; expiresAt: Date | null; status: string }[];
  };
}

const accounts = {
  model: "billingAccounts",
  select: ["userId", "plan", "planExpiresAt", "subscriptionSource"],
};
const wallets = {
  model: "billingWallets",
  select: ["userId", "periodCredits", "permanentCredits", "reservedCredits", "periodExpiresAt"],
};

function plan(account?: Plan) {
  return {
    plan: account?.plan ?? null,
    source: account?.subscriptionSource ?? null,
    expiresAt: account?.planExpiresAt ?? null,
  };
}

function credits(balance: Credits & { available: number }) {
  return {
    available: balance.available,
    period: balance.periodCredits,
    permanent: balance.permanentCredits,
    reserved: balance.reservedCredits,
  };
}

export async function billingSnapshot(db: Reader, views?: BillingViews, id?: string) {
  if (!views) throw new APIError("NOT_FOUND");
  if (!id) {
    return {
      activeSubscriptions: views.subscription
        ? await db.count({ model: accounts.model, where: views.subscription.active() })
        : null,
      wallets: views.credits ? await db.count({ model: "billingWallets" }) : null,
    };
  }
  if (!(await db.findOne({ model: "user", where: [{ field: "id", value: id }], select: ["id"] })))
    throw new APIError("NOT_FOUND");
  const where = [{ field: "userId", value: id }];
  const account = views.subscription
    ? await db.findOne<Plan & { subscriptionConflict: string | null }>({
        model: accounts.model,
        select: [...accounts.select, "subscriptionConflict"],
        where,
      })
    : null;
  const wallet = views.credits && (await db.findOne<Wallet>({ ...wallets, where }));
  const active = await views.licenses?.active(id);
  return {
    ...plan(views.subscription?.project(account)),
    conflict: account?.subscriptionConflict ?? null,
    credits: wallet && views.credits ? credits(views.credits(wallet)) : null,
    licenses: active?.map(({ license, expiresAt }) => ({ license, expiresAt })) ?? null,
  };
}

/* One indexed range read and one batch of profiles. Never walk previous pages. */
const cursor = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => !id.includes("\0"));
export const billingPage = z
  .strictObject({ before: cursor.optional(), after: cursor.optional() })
  .refine(({ before, after }) => !(before && after));
type Page = z.output<typeof billingPage>;
type Owner = { userId: string };
const pageSize = 25;
const receiptLimit = 100;

function range({ before, after }: Page, filters: Where = []) {
  const operator = before ? "lt" : after ? "gt" : "ne";
  const sortBy = { field: "userId", direction: before ? "desc" : "asc" } as const;
  return {
    where: [...filters, { field: "userId", operator, value: before ?? after ?? null } as const],
    sortBy,
    limit: pageSize + 1,
  };
}

async function page<T extends Owner>(db: Reader, q: Page, rows: T[], more = rows.length > pageSize) {
  const batch = rows.slice(0, pageSize);
  if (q.before) batch.reverse();
  const profiles = await people(db, batch);
  const items = batch.map((row) => {
    const user = profiles.get(row.userId);
    return { ...row, name: user?.name, email: user?.email };
  });
  return {
    items,
    previous: q.after || (q.before && more) ? items[0]?.userId : undefined,
    next: q.before || more ? items.at(-1)?.userId : undefined,
  };
}

export async function subscriptions(db: Reader, views: BillingViews | undefined, q: Page) {
  if (!views?.subscription) throw new APIError("NOT_FOUND");
  const rows = await db.findMany<Plan & Owner>({ ...accounts, ...range(q, views.subscription.active()) });
  return page(
    db,
    q,
    rows.map((row) => ({ userId: row.userId, ...plan(row) })),
  );
}

export async function balances(db: Reader, views: BillingViews | undefined, q: Page) {
  const project = views?.credits;
  if (!project) throw new APIError("NOT_FOUND");
  const rows = await db.findMany<Wallet & Owner>({ ...wallets, ...range(q) });
  return page(
    db,
    q,
    rows.map((row) => ({ userId: row.userId, credits: credits(project(row)) })),
  );
}

/* Keep each owner's renewals together. The last owner may straddle the read limit,
 * so start that owner again on the next page instead of guessing an expiry. */
export async function licenses(db: Reader, views: BillingViews | undefined, q: Page) {
  const view = views?.licenses;
  if (!view) throw new APIError("NOT_FOUND");
  const receipts = await db.findMany<Receipt & Owner>({
    model: "billingLicensePayments",
    select: ["userId", "license", "paidAt", "refunded"],
    ...range(q),
    limit: receiptLimit + 1,
  });
  const groups = [...Map.groupBy(receipts, (row) => row.userId)];
  const full = receipts.length > receiptLimit;
  if (full && groups.length > 1) groups.pop();
  const rows = groups.slice(0, pageSize).map(([userId, payments]) => ({
    userId,
    licenses: payments.length > receiptLimit ? null : view.history(payments),
  }));
  return page(db, q, rows, full || groups.length > pageSize);
}
