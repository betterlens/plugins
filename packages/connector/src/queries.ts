import type { DBAdapter } from "better-auth";
import { APIError } from "better-auth/api";
import { z } from "zod";

export type Reader = Pick<DBAdapter, "findOne" | "findMany" | "count">;
export type Where = NonNullable<Parameters<Reader["findMany"]>[0]["where"]>;

export const pagination = z.strictObject({
  page: z.coerce.number().int().min(1).max(10_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type Pagination = z.output<typeof pagination>;
const verified = z.enum(["true", "false"]).optional();
// Keep partial search separate from exact lookups. Reject LIKE wildcards and escapes.
const name = z
  .string()
  .trim()
  .max(256)
  .regex(/[\p{L}\p{N}]{3}/u)
  .regex(/^[^%_\\\0]+$/);
export const filters = z.union([
  pagination.extend({
    q: z.string().trim().max(256).optional(),
    verified,
    sort: z.enum(["createdAt", "name", "email"]).default("createdAt"),
    order: z.enum(["asc", "desc"]).default("desc"),
  }),
  z.strictObject({ name, verified }),
]);

export const active = () => ({ field: "expiresAt", operator: "gt" as const, value: new Date() });
const profile = ["id", "name", "email", "emailVerified", "createdAt"];
export type User = { id: string; name: string; email: string; emailVerified: boolean; createdAt: Date };
export type Session = {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
  createdAt: Date;
  expiresAt: Date;
};

function user({ id, name, email, emailVerified, createdAt }: User) {
  return { id, name, email, emailVerified, createdAt };
}
export function session({ ipAddress, userAgent, createdAt, expiresAt }: Session) {
  return { ip: ipAddress ?? null, userAgent: userAgent ?? null, createdAt, expiresAt };
}

export function windowFor({ page, limit }: Pagination) {
  return { offset: (page - 1) * limit, limit: limit + 1 };
}

/* Both registration summaries use the same UTC day boundaries. */
export async function registrations(db: Reader, model: "user" | "waitlist") {
  const asOf = new Date();
  const day = Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate());
  const signups = (days: number) =>
    db.count({
      model,
      where: [{ field: "createdAt", operator: "gte", value: new Date(day - (days - 1) * 86_400_000) }],
    });
  return { asOf, new7: await signups(7), new30: await signups(30), total: await db.count({ model }) };
}

export async function overview(db: Reader, hasSessions: boolean) {
  const { total, ...counts } = await registrations(db, "user");
  const latest = await db.findMany<User>({
    model: "user",
    select: profile,
    limit: 5,
    sortBy: { field: "createdAt", direction: "desc" },
  });
  return {
    ...counts,
    users: total,
    sessions: hasSessions ? await db.count({ model: "session", where: [active()] }) : null,
    recentSignups: latest.map(user),
  };
}

export async function waitlistEntries(db: Reader, page: Pagination) {
  const rows = await db.findMany<{ email: string; locale?: string | null; createdAt: Date }>({
    model: "waitlist",
    select: ["email", "locale", "createdAt"],
    sortBy: { field: "email", direction: "asc" },
    ...windowFor(page),
  });
  return {
    hasMore: rows.length > page.limit,
    items: rows.slice(0, page.limit).map(({ email, locale, createdAt }) => ({
      email,
      locale: locale ?? null,
      createdAt,
    })),
  };
}

/* Directory. Never load more than one batch of links per type.
 * If a page exceeds the limit, leave the column unknown instead of reporting partial counts. */
const linkLimit = 500;

export async function users(db: Reader, f: z.output<typeof filters>, hasSessions: boolean) {
  const where: Where = [];
  if (f.verified) where.push({ field: "emailVerified", value: f.verified === "true" });
  const byName = "name" in f;
  if (byName) where.push({ field: "name", operator: "contains", mode: "insensitive", value: f.name });
  else if (f.q)
    where.push(
      f.q.includes("@")
        ? { field: "email", operator: "in", value: [f.q, f.q.toLowerCase()] }
        : { field: "id", value: f.q },
    );
  const rows = await db.findMany<User>({
    model: "user",
    select: profile,
    where,
    ...(byName ? { limit: 25 } : { sortBy: { field: f.sort, direction: f.order }, ...windowFor(f) }),
  });
  if (!rows.length) return { users: [], hasMore: false };
  const page = byName ? rows : rows.slice(0, f.limit);
  const links = new Map(page.map((row) => [row.id, { providers: new Set<string>(), sessions: 0 }]));
  const ids = { field: "userId", operator: "in" as const, value: [...links.keys()] };
  const accounts = await db.findMany<{ userId: string; providerId: string }>({
    model: "account",
    select: ["userId", "providerId"],
    where: [ids],
    limit: linkLimit + 1,
  });
  for (const row of accounts) links.get(row.userId)?.providers.add(row.providerId);
  const sessions = hasSessions
    ? await db.findMany<{ userId: string }>({
        model: "session",
        select: ["userId"],
        where: [ids, active()],
        limit: linkLimit + 1,
      })
    : null;
  for (const row of sessions ?? []) {
    const link = links.get(row.userId);
    if (link) link.sessions++;
  }
  return {
    hasMore: rows.length > page.length,
    users: page.map((row) => {
      const link = links.get(row.id)!;
      return {
        ...user(row),
        providers: accounts.length <= linkLimit ? [...link.providers].sort() : null,
        sessions: sessions && sessions.length <= linkLimit ? link.sessions : null,
      };
    }),
  };
}

/* The profile sheet shows only the most recent records. */
const detailLimit = 100;

export async function detail(db: Reader, id: string, hasSessions: boolean) {
  const row = await db.findOne<User>({ model: "user", select: profile, where: [{ field: "id", value: id }] });
  if (!row) throw new APIError("NOT_FOUND");
  const owner = { field: "userId", value: id };
  const recent = { sortBy: { field: "createdAt", direction: "desc" as const }, limit: detailLimit + 1 };
  const accounts = await db.findMany<{ providerId: string; accountId: string; createdAt: Date }>({
    model: "account",
    select: ["providerId", "accountId", "createdAt"],
    where: [owner],
    ...recent,
  });
  const sessions = hasSessions
    ? await db.findMany<Session>({
        model: "session",
        select: ["ipAddress", "userAgent", "createdAt", "expiresAt"],
        where: [owner, active()],
        ...recent,
      })
    : null;
  return {
    ...user(row),
    accounts: accounts
      .slice(0, detailLimit)
      .map(({ providerId, accountId, createdAt }) => ({ provider: providerId, accountId, createdAt })),
    moreAccounts: accounts.length > detailLimit,
    sessions: sessions?.slice(0, detailLimit).map(session) ?? null,
    moreSessions: (sessions?.length ?? 0) > detailLimit,
  };
}
