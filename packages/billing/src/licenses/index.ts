import { createHash, randomBytes } from "node:crypto";
import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt, type SecretConfig } from "better-auth/crypto";
import { z } from "zod";
import { identifier } from "../credits/schema.js";
import { signer, type SigningOptions } from "./signature.js";

const text = { type: "string", required: true } as const;
const optional = { type: "string", required: false } as const;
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
      codeHash: { ...text, unique: true },
      encryptedCode: text,
      fingerprint: optional,
      deviceName: optional,
    },
  },
} satisfies BetterAuthPlugin["schema"];

export interface LicenseState {
  license: string;
  status: string;
  expiresAt: Date;
  cancelAtPeriodEnd: boolean;
}

type Row = LicenseState & {
  id: string;
  fingerprint: string | null;
  deviceName: string | null;
  encryptedCode: string;
  revision: string;
};

const model = "billingLicenses";
const digest = (code: string) => createHash("sha256").update(code).digest("hex");
const activatePath = "/licenses/activate";
const activation = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  deviceName: z.string().trim().min(1).max(100).optional(),
});

export function licenses(
  database: () => DBAdapter,
  names: string[],
  now: () => Date,
  signing: SigningOptions,
) {
  const sign = signer(signing);
  let key: string | SecretConfig;

  /* One stable code per subscription. Concurrent notifications must re-read Stripe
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
      const code = randomBytes(24).toString("base64url");
      const encryptedCode = await symmetricEncrypt({ key, data: code });
      try {
        await db.create({
          model,
          data: { userId, subscriptionId, ...state, revision, codeHash: digest(code), encryptedCode },
        });
        return true;
      } catch (error) {
        if (!(await db.findOne({ model, where, select: ["id"] }))) throw error;
      }
    }
    throw new Error("Concurrent license update");
  }

  /* Only the signed-in owner can retrieve the code. Connector reads never decrypt it. */
  function project({ license, status, expiresAt }: Pick<LicenseState, "license" | "status" | "expiresAt">) {
    if (status === "active" && (expiresAt <= now() || !names.includes(license))) status = "expired";
    return { license, status, expiresAt };
  }

  async function list(userId: string, after?: string) {
    const rows = await database().findMany<Row>({
      model,
      select: [
        "id",
        "license",
        "status",
        "expiresAt",
        "cancelAtPeriodEnd",
        "fingerprint",
        "deviceName",
        "encryptedCode",
      ],
      where: [
        { field: "userId", value: identifier(userId) },
        ...(after ? [{ field: "id", operator: "gt" as const, value: identifier(after) }] : []),
      ],
      sortBy: { field: "id", direction: "asc" },
      limit: 51,
    });
    const items = await Promise.all(
      rows.slice(0, 50).map(async (row) => {
        const state = project(row);
        return {
          id: row.id,
          ...state,
          cancelAtPeriodEnd: row.cancelAtPeriodEnd,
          activated: !!row.fingerprint,
          deviceName: row.deviceName ?? null,
          code: state.status === "active" ? await symmetricDecrypt({ key, data: row.encryptedCode }) : null,
        };
      }),
    );
    return { items, next: rows.length > 50 ? items.at(-1)!.id : undefined };
  }

  /* Bind once. An identical retry can refresh the signed expiry without another write. */
  async function activate({ code, fingerprint, deviceName }: z.output<typeof activation>) {
    const db = database();
    const where = [{ field: "codeHash", value: digest(code) }];
    const denied = () => new APIError("FORBIDDEN", { message: "License unavailable" });
    const read = () =>
      db.findOne<Row>({
        model,
        where,
        select: ["id", "license", "status", "expiresAt", "revision", "fingerprint"],
      });
    let row = await read();
    if (row && !row.fingerprint && project(row).status === "active") {
      const changed = await db.updateMany({
        model,
        where: [...where, { field: "revision", value: row.revision }, { field: "fingerprint", value: null }],
        update: { fingerprint, deviceName: deviceName ?? null },
      });
      if (!changed) row = await read();
      else row.fingerprint = fingerprint;
    }
    if (!row || row.fingerprint !== fingerprint || project(row).status !== "active") throw denied();
    return { token: await sign({ ...row, fingerprint }) };
  }

  // Bound public traffic across IPs before any adapter call. Never queue requests.
  const attempts: number[] = [];
  let inFlight = 0;
  const metadata = { noStore: true } as const;
  return {
    bind(secret: string | SecretConfig) {
      key = secret;
    },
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
    rateLimit: [{ pathMatcher: (path: string) => path === activatePath, window: 60, max: 10 }],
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
      activateLicense: createAuthEndpoint(
        activatePath,
        { method: "POST", metadata, body: activation },
        async (ctx) => {
          const time = Date.now();
          while (attempts.length && attempts[0]! <= time) attempts.shift();
          if (inFlight >= 4 || attempts.length >= 100) {
            const retry = attempts.length >= 100 ? Math.ceil((attempts[0]! - time) / 1000) : 1;
            ctx.setHeader("X-Retry-After", String(retry));
            throw new APIError("TOO_MANY_REQUESTS");
          }
          attempts.push(time + 60_000);
          inFlight++;
          try {
            return ctx.json(await activate(ctx.body));
          } finally {
            inFlight--;
          }
        },
      ),
    },
  };
}

export type Licenses = ReturnType<typeof licenses>;
