import { APIError } from "better-auth/api";
import {
  active,
  windowFor,
  session,
  type Reader,
  type User,
  type Session,
  type Pagination,
} from "./queries.js";

/* Active sessions and optional organization plugin */
export async function people(db: Reader, rows: { userId: string }[]) {
  if (!rows.length) return new Map<string, User>();
  const profiles = await db.findMany<User>({
    model: "user",
    where: [{ field: "id", operator: "in", value: rows.map((r) => r.userId) }],
    select: ["id", "name", "email"],
    limit: rows.length,
  });
  return new Map(profiles.map((row) => [row.id, row]));
}

export async function sessions(db: Reader, page: Pagination) {
  const rows = await db.findMany<Session>({
    model: "session",
    where: [active()],
    sortBy: { field: "createdAt", direction: "desc" },
    select: ["userId", "ipAddress", "userAgent", "createdAt", "expiresAt"],
    ...windowFor(page),
  });
  const profiles = await people(db, rows);
  return {
    hasMore: rows.length > page.limit,
    items: rows.slice(0, page.limit).map((row) => {
      const profile = profiles.get(row.userId);
      return { userId: row.userId, name: profile?.name, email: profile?.email, ...session(row) };
    }),
  };
}

export async function organizations(db: Reader, page: Pagination) {
  const rows = await db.findMany<{ id: string; name: string; slug: string; createdAt: Date }>({
    model: "organization",
    select: ["id", "name", "slug", "createdAt"],
    sortBy: { field: "name", direction: "asc" },
    ...windowFor(page),
  });
  return {
    hasMore: rows.length > page.limit,
    items: rows.slice(0, page.limit).map(({ id, name, slug, createdAt }) => ({ id, name, slug, createdAt })),
  };
}

export async function members(db: Reader, id: string, page: Pagination) {
  const org = await db.findOne<{ name: string }>({
    model: "organization",
    select: ["name"],
    where: [{ field: "id", value: id }],
  });
  if (!org) throw new APIError("NOT_FOUND");
  const rows = await db.findMany<{ userId: string; role: string; createdAt: Date }>({
    model: "member",
    select: ["userId", "role", "createdAt"],
    where: [{ field: "organizationId", value: id }],
    sortBy: { field: "createdAt", direction: "asc" },
    ...windowFor(page),
  });
  const profiles = await people(db, rows);
  return {
    name: org.name,
    hasMore: rows.length > page.limit,
    items: rows.slice(0, page.limit).map(({ userId, role, createdAt }) => {
      const profile = profiles.get(userId);
      return { userId, role, createdAt, name: profile?.name, email: profile?.email };
    }),
  };
}
