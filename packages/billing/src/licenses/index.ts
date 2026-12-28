import { createHash } from "node:crypto";
import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { z } from "zod";
import { identifier } from "../credits/schema.js";

const text = { type: "string", required: true } as const;
export const licenseSchema = {
  billingLicenses: {
    fields: {
      userId: { ...text, index: true, references: { model: "user", field: "id", onDelete: "cascade" } },
      subscriptionId: { ...text, unique: true },
      license: text,
      status: text,
      expiresAt: { type: "date", required: true },
      cancelAtPeriodEnd: { type: "boolean", required: true },
      revision: text,
    },
  },
  billingLicenseDevices: {
    fields: {
      licenseId: {
        ...text,
        index: true,
        references: { model: "billingLicenses", field: "id", onDelete: "cascade" },
      },
      digest: text,
      deviceName: text,
      registeredAt: { type: "date", required: true },
      lastSeenAt: { type: "date", required: true },
      revokedAt: { type: "date", required: false },
    },
  },
} satisfies BetterAuthPlugin["schema"];

export interface LicenseState {
  license: string;
  status: string;
  expiresAt: Date;
  cancelAtPeriodEnd: boolean;
}

type Row = LicenseState & { id: string };
type Device = {
  licenseId: string;
  id: string;
  digest: string;
  deviceName: string;
  registeredAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
};
type Limits = { maxDevices: number; maxReplacementsPerMonth: number };
const model = "billingLicenses";
const devices = "billingLicenseDevices";
const month = 30 * 86400_000;
const id = z.string().min(1).max(256);
const selection = z.strictObject({ licenseId: id });
const device = selection.extend({ deviceId: z.string().regex(/^[a-f0-9]{64}$/) });
const registration = device.extend({ deviceName: z.string().trim().min(1).max(100) });
const replacement = registration.extend({ replaceId: id });

export function licenses(database: () => DBAdapter, limits: Map<string, Limits>, now: () => Date) {
  const names = [...limits.keys()];

  /* One stable license per subscription. Concurrent notifications must re-read Stripe
   * if another delivery committed while the provider request was in flight. */
  async function sync(userId: string, subscriptionId: string, read: () => Promise<LicenseState | null>) {
    const db = database();
    const where = [{ field: "subscriptionId", value: identifier(subscriptionId) }];
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await db.findOne<{ userId: string; revision: string }>({
        model,
        where,
        select: ["userId", "revision"],
      });
      if (row && row.userId !== userId) throw new Error("License owner mismatch");
      const state = await read();
      if (!state && !row) return false;
      const revision = crypto.randomUUID();
      if (row) {
        const updated = await db.updateMany({
          model,
          where: [...where, { field: "revision", value: row.revision }],
          update: { ...(state ?? { status: "canceled" }), revision },
        });
        if (updated === 1) return !!state;
        continue;
      }
      try {
        await db.create({
          model,
          data: { userId, subscriptionId, ...state, revision },
        });
        return true;
      } catch (error) {
        if (!(await db.findOne({ model, where, select: ["id"] }))) throw error;
      }
    }
    throw new Error("Concurrent license update");
  }

  /* Device records are private to the owner. The connector sees only the license projection. */
  function project({ license, status, expiresAt }: Pick<LicenseState, "license" | "status" | "expiresAt">) {
    if (status === "active" && (expiresAt <= now() || !names.includes(license))) status = "expired";
    return { license, status, expiresAt };
  }

  async function list(userId: string, after?: string) {
    const rows = await database().findMany<Row>({
      model,
      select: ["id", "license", "status", "expiresAt", "cancelAtPeriodEnd"],
      where: [
        { field: "userId", value: identifier(userId) },
        ...(after ? [{ field: "id", operator: "gt" as const, value: identifier(after) }] : []),
      ],
      sortBy: { field: "id", direction: "asc" },
      limit: 51,
    });
    const items = rows.slice(0, 50).map((row) => ({
      id: row.id,
      ...project(row),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    }));
    return { items, next: rows.length > 50 ? items.at(-1)!.id : undefined };
  }

  /* Serialize a single license before counting slots or charging a replacement.
   * Keep revoked rows for the rolling allowance. No separate release operation. */
  type Input = z.output<typeof selection> & Partial<z.output<typeof replacement>>;
  async function manage(userId: string, input: Input) {
    const where = [
      { field: "id", value: input.licenseId },
      { field: "userId", value: userId },
    ];
    return database().transaction(async (tx) => {
      if (!(await tx.updateMany({ model, where, update: { userId } }))) throw new APIError("NOT_FOUND");
      const row = await tx.findOne<Row>({ model, where });
      if (!row) throw new APIError("NOT_FOUND");
      const state = project(row);
      const policy = limits.get(row.license);
      const time = now();
      const scope = [{ field: "licenseId", value: row.id }];
      const active = await tx.findMany<Device>({
        model: devices,
        where: [...scope, { field: "revokedAt", value: null }],
        limit: 1000,
        sortBy: { field: "registeredAt", direction: "asc" },
      });
      const digest = input.deviceId && createHash("sha256").update(input.deviceId).digest("hex");
      let current = active.find((d) => d.digest === digest);
      if (input.deviceName && (!policy || state.status !== "active")) throw new APIError("FORBIDDEN");
      if (current) {
        current.lastSeenAt = time;
        if (input.deviceName) current.deviceName = input.deviceName;
        await tx.update({
          model: devices,
          where: [{ field: "id", value: current.id }],
          update: { lastSeenAt: time, deviceName: current.deviceName },
        });
      }
      const recent = await tx.findMany<Device>({
        model: devices,
        select: ["revokedAt"],
        limit: 1000,
        where: [...scope, { field: "revokedAt", operator: "gt", value: new Date(+time - month) }],
        sortBy: { field: "revokedAt", direction: "desc" },
      });
      if (policy && input.deviceName && digest && !current) {
        if (input.replaceId) {
          const index = active.findIndex((d) => d.id === input.replaceId);
          if (index < 0 || recent.length >= policy.maxReplacementsPerMonth)
            throw new APIError("CONFLICT", { message: "Replacement unavailable" });
          const [removed] = active.splice(index, 1);
          await tx.update({
            model: devices,
            where: [{ field: "id", value: removed!.id }],
            update: { revokedAt: time },
          });
          recent.unshift({ ...removed!, revokedAt: time });
        }
        if (active.length >= policy.maxDevices)
          throw new APIError("CONFLICT", { message: "Device limit reached" });
        current = await tx.create<Device>({
          model: devices,
          data: {
            licenseId: row.id,
            deviceName: input.deviceName,
            digest,
            registeredAt: time,
            lastSeenAt: time,
            revokedAt: null,
          },
        });
        active.push(current);
      }
      const allowance = policy?.maxReplacementsPerMonth ?? 0;
      const oldest = recent[allowance - 1]?.revokedAt;
      return {
        ...state,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        deviceAuthorized: !!current,
        currentDeviceId: current?.id ?? null,
        maxDevices: policy?.maxDevices ?? 0,
        replacementsRemaining: Math.max(0, allowance - recent.length),
        nextReplacementAt: oldest ? new Date(+oldest + month) : null,
        devices: active.map(({ id, deviceName, registeredAt, lastSeenAt }) => ({
          id,
          deviceName,
          registeredAt,
          lastSeenAt,
        })),
      };
    });
  }

  /* Only authenticated owner requests can list, register or replace a device. */
  const metadata = { noStore: true } as const;
  const post = { method: "POST" as const, metadata, use: [sensitiveSessionMiddleware] };
  return {
    sync,
    view: {
      project,
      active: () => [
        { field: "status", value: "active" },
        { field: "license", operator: "in" as const, value: names },
        { field: "expiresAt", operator: "gt" as const, value: now() },
      ],
    },
    commands: { list },
    rateLimit: [{ pathMatcher: (path: string) => path.startsWith("/licenses/"), window: 60, max: 60 }],
    endpoints: {
      listLicenses: createAuthEndpoint(
        "/licenses/list",
        {
          method: "GET",
          metadata,
          use: [sensitiveSessionMiddleware],
          query: z.strictObject({ after: z.string().min(1).max(256).optional() }).optional(),
        },
        async (ctx) => ctx.json(await list(ctx.context.session.user.id, ctx.query?.after)),
      ),
      listDevices: createAuthEndpoint("/licenses/list-devices", { ...post, body: selection }, async (ctx) =>
        ctx.json(await manage(ctx.context.session.user.id, ctx.body)),
      ),
      registerDevice: createAuthEndpoint(
        "/licenses/register-device",
        { ...post, body: registration },
        async (ctx) => ctx.json(await manage(ctx.context.session.user.id, ctx.body)),
      ),
      replaceDevice: createAuthEndpoint(
        "/licenses/replace-device",
        { ...post, body: replacement },
        async (ctx) => ctx.json(await manage(ctx.context.session.user.id, ctx.body)),
      ),
      checkLicense: createAuthEndpoint("/licenses/check", { ...post, body: device }, async (ctx) =>
        ctx.json(await manage(ctx.context.session.user.id, ctx.body)),
      ),
    },
  };
}

export type Licenses = ReturnType<typeof licenses>;
