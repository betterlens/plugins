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
type Usage = { creditsConsumed: number; requestCount: number };
type Funds = Usage &
  Owner & { permanentCredits: number; openingCredits: number | null; reservedCredits: number };
type Period = Usage & Owner & { periodId: string; endsAt: Date; periodCredits: number; quota: number | null };
type Subscription = Owner & Omit<Plan, "planExpiresAt"> & { endsAt: Date };
type License = { license: string; status: string; expiresAt: Date };
const licenseModel = "billingLicenses";

/* Billing owns the rules. Both the directory and the profile project the same stored fields. */
export interface BillingViews {
  subscription?: {
    project(row: Plan | null): Plan;
    active(): Where;
  };
  credits?: {
    active(): Where;
    expireOpening(accounts: Funds[]): Promise<void>;
    balance(row: Funds, period?: Period | null): Credits & Usage & { available: number };
  };
  licenses?: {
    project(row: License): License;
    active(): Where;
  };
}

const periods = {
  model: "billingPeriods",
  select: ["userId", "plan", "endsAt", "subscriptionSource"],
};
const wallets = {
  model: "billingAccounts",
  select: [
    "userId",
    "openingCredits",
    "permanentCredits",
    "reservedCredits",
    "creditsConsumed",
    "requestCount",
  ],
};
const initialized: Where = [{ field: "touchedAt", operator: "ne", value: null }];
const allowance = [
  "userId",
  "periodId",
  "periodCredits",
  "quota",
  "endsAt",
  "creditsConsumed",
  "requestCount",
];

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
        ? await db.count({ model: periods.model, where: views.subscription.active() })
        : null,
      wallets: views.credits ? await db.count({ model: wallets.model, where: initialized }) : null,
    };
  }
  if (!(await db.findOne({ model: "user", where: [{ field: "id", value: id }], select: ["id"] })))
    throw new APIError("NOT_FOUND");
  const where = [{ field: "userId", value: id }];
  const account =
    views.subscription &&
    (await db.findOne<{ subscriptionConflict: string | null }>({
      model: wallets.model,
      where,
      select: ["subscriptionConflict"],
    }));
  const access =
    views.subscription &&
    (await db.findOne<Subscription>({
      ...periods,
      where: [...where, ...views.subscription.active()],
    }));
  const funds = views.credits && (await db.findOne<Funds>({ ...wallets, where: [...where, ...initialized] }));
  const period =
    funds &&
    views.credits &&
    (await db.findOne<Period>({
      model: periods.model,
      where: [...where, ...views.credits.active()],
      select: allowance,
    }));
  if (funds && !period?.quota) await views.credits?.expireOpening([funds]);
  const wallet = funds && views.credits?.balance(funds, period);
  const active =
    views.licenses &&
    (await db.findMany<Pick<License, "license" | "expiresAt">>({
      model: licenseModel,
      select: ["license", "expiresAt"],
      where: [...where, ...views.licenses.active()],
      limit: profileLimit + 1,
    }));
  return {
    ...plan(views.subscription?.project(access ? { ...access, planExpiresAt: access.endsAt } : null)),
    conflict: account?.subscriptionConflict ?? null,
    credits: wallet ? credits(wallet) : null,
    usage: wallet ? { consumed: wallet.creditsConsumed, requests: wallet.requestCount } : undefined,
    licenses:
      active && active.length <= profileLimit
        ? active.map(({ license, expiresAt }) => ({ license, expiresAt }))
        : null,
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
export const licensePage = billingPage.safeExtend({ userId: cursor.optional() });
type Page = z.output<typeof billingPage>;
type Owner = { userId: string };
const pageSize = 25;
const profileLimit = 100;

function range({ before, after }: Page, filters: Where = [], field = "userId") {
  const where = [...filters];
  if (before) where.push({ field, operator: "lt", value: before });
  if (after) where.push({ field, operator: "gt", value: after });
  return {
    where,
    sortBy: { field, direction: before ? "desc" : "asc" } as const,
    limit: pageSize + 1,
  };
}

function paginate<T>(q: Page, rows: T[], key: (row: T) => string) {
  const more = rows.length > pageSize;
  const batch = rows.slice(0, pageSize);
  if (q.before) batch.reverse();
  return {
    batch,
    previous: batch.length && (q.after || (q.before && more)) ? key(batch[0]!) : undefined,
    next: batch.length && (q.before || more) ? key(batch.at(-1)!) : undefined,
  };
}

async function withPeople<T extends Owner>(db: Reader, rows: T[]) {
  const profiles = await people(db, rows);
  return rows.map((row) => {
    const user = profiles.get(row.userId);
    return { ...row, name: user?.name, email: user?.email };
  });
}

async function page<T extends Owner>(db: Reader, q: Page, rows: T[]) {
  const { batch, ...links } = paginate(q, rows, (row) => row.userId);
  return { items: await withPeople(db, batch), ...links };
}

export async function subscriptions(db: Reader, views: BillingViews | undefined, q: Page) {
  if (!views?.subscription) throw new APIError("NOT_FOUND");
  const rows = await db.findMany<Subscription>({ ...periods, ...range(q, views.subscription.active()) });
  return page(
    db,
    q,
    rows.map((row) => ({ userId: row.userId, ...plan({ ...row, planExpiresAt: row.endsAt }) })),
  );
}

export async function balances(db: Reader, views: BillingViews | undefined, q: Page) {
  const project = views?.credits;
  if (!project) throw new APIError("NOT_FOUND");
  const rows = await db.findMany<Funds>({ ...wallets, ...range(q, initialized) });
  await project.expireOpening(rows);
  const ids = rows.slice(0, pageSize).map((row) => row.userId);
  const periodsByUser = new Map(
    (ids.length
      ? await db.findMany<Period>({
          model: periods.model,
          select: allowance,
          limit: ids.length,
          where: [{ field: "userId", operator: "in", value: ids }, ...project.active()],
        })
      : []
    ).map((period) => [period.userId, period]),
  );
  return page(
    db,
    q,
    rows.map((row) => ({
      userId: row.userId,
      credits: credits(project.balance(row, periodsByUser.get(row.userId))),
    })),
  );
}

/* Page by license before grouping owners. An account can span any number of pages. */
export async function licenses(db: Reader, views: BillingViews | undefined, q: z.output<typeof licensePage>) {
  const view = views?.licenses;
  if (!view) throw new APIError("NOT_FOUND");
  const filters = q.userId ? [{ field: "userId", value: q.userId }] : [];
  const rows = await db.findMany<License & Owner & { id: string }>({
    model: licenseModel,
    select: ["id", "userId", "license", "status", "expiresAt"],
    ...range(q, filters, "id"),
  });
  const { batch, ...links } = paginate(q, rows, (row) => row.id);
  const owners = [...Map.groupBy(batch, (row) => row.userId)].map(([userId, entries]) => ({
    userId,
    licenses: entries.map((row) => ({ id: row.id, ...view.project(row) })),
  }));
  return { items: await withPeople(db, owners), ...links };
}
