import { createHash } from "node:crypto";
import type { DBAdapter, DBTransactionAdapter as Tx } from "better-auth";
import { amount, CreditError, identifier, signedAmount, type Reservation, type Wallet } from "./schema.js";

export function assertTransactional(adapter: DBAdapter) {
  if (
    adapter.id !== "kysely" ||
    !adapter.options?.adapterConfig?.transaction ||
    !["sqlite", "postgres"].includes(adapter.options.type)
  )
    throw new Error("Billing requires Better Auth's transactional SQLite or PostgreSQL adapter");
}

export interface WalletConfig {
  initialCredits: number;
  recurring: boolean;
  idempotencyMs: number;
  reservationTimeoutMs: number;
  now: () => Date;
  refreshExpired?: (userId: string) => Promise<void>;
}

type StoredBalance = Pick<
  Wallet,
  "periodId" | "permanentCredits" | "periodCredits" | "periodExpiresAt" | "reservedCredits"
>;

export function balance(w: StoredBalance, now: Date) {
  const { permanentCredits, reservedCredits } = w;
  const live = w.periodExpiresAt && w.periodExpiresAt > now;
  // The opening allowance has no receipt or expiry. A paid period replaces it.
  const periodCredits = live || (w.periodId === null && !w.periodExpiresAt) ? w.periodCredits : 0;
  const available = signedAmount(periodCredits + permanentCredits);
  // A deficit can expire. Leave room to return every reservation without relying on it.
  signedAmount(Math.max(0, periodCredits) + Math.max(0, permanentCredits) + reservedCredits);
  return {
    periodCredits,
    permanentCredits,
    reservedCredits,
    periodExpiresAt: live ? w.periodExpiresAt : null,
    available,
  };
}

/* Return unused credits to the balances that funded the reservation. */
export function giveBack(w: Wallet, r: Reservation, used: number) {
  w.reservedCredits -= r.periodReserved + r.permanentReserved;
  if (r.periodId === w.periodId) w.periodCredits += Math.max(0, r.periodReserved - used);
  w.permanentCredits += r.permanentReserved - Math.max(0, used - r.periodReserved);
}

function overdue(userId: string, now: Date) {
  return [
    { field: "userId", value: userId },
    { field: "status", value: "pending" },
    { field: "expiresAt", operator: "lte" as const, value: now },
  ];
}

/* Claim the opening allowance in the same transaction as the wallet. */
async function claimWelcome(db: Tx, userId: string, email: string) {
  const accounts = await db.findMany<{ providerId: string; accountId: string }>({
    model: "account",
    where: [{ field: "userId", value: userId }, { field: "providerId", operator: "ne", value: "credential" }],
    select: ["providerId", "accountId"],
  });
  const identities = accounts.map(({ providerId, accountId }) => providerId + ":" + accountId);
  if (!identities.length) identities.push("email:" + email.trim().toLowerCase());
  let eligible = true;
  for (const identity of identities.sort()) {
    const identityHash = createHash("sha256").update(identity).digest("hex");
    const model = "billingWelcomeCredits";
    if (await db.findOne({ model, where: [{ field: "identityHash", value: identityHash }] })) eligible = false;
    else await db.create({ model, data: { identityHash } });
  }
  return eligible;
}

async function openingBalance(db: Tx, userId: string, config: WalletConfig): Promise<Wallet> {
  const owner = await db.findOne<{ email: string }>({
    model: "user", where: [{ field: "id", value: userId }], select: ["email"],
  });
  if (!owner) throw new CreditError("UNKNOWN_USER");
  const opening = config.initialCredits && await claimWelcome(db, userId, owner.email) ? config.initialCredits : 0;
  return {
    userId,
    periodId: null,
    periodExpiresAt: null,
    permanentCredits: config.recurring ? 0 : opening,
    periodCredits: config.recurring ? opening : 0,
    reservedCredits: 0,
    creditsConsumed: 0,
    requestCount: 0,
  };
}

async function storedBalance(db: DBAdapter, userId: string, now: Date) {
  const row = await db.findOne<StoredBalance>({
    model: "billingWallets",
    where: [{ field: "userId", value: identifier(userId) }],
    select: ["periodId", "periodCredits", "permanentCredits", "reservedCredits", "periodExpiresAt"],
  });
  return row ? balance(row, now) : null;
}

export async function readBalance(db: DBAdapter, userId: string, config: WalletConfig) {
  identifier(userId);
  const now = config.now();
  // Check for overdue holds first. A concurrent release can only make the subsequent wallet read newer.
  if (!(await db.findOne({ model: "billingUsage", where: overdue(userId, now) }))) {
    const stored = await storedBalance(db, userId, now);
    if (stored) return stored;
    if (!config.initialCredits) return balance(await openingBalance(db, userId, config), now);
  }
  return walletTransaction(db, (tx) => withWallet(tx, userId, config, balance));
}

async function expire(tx: Tx, w: Wallet, now: Date) {
  const where = overdue(w.userId, now);
  for (;;) {
    const rows = await tx.findMany<Reservation>({ model: "billingUsage", where, limit: 100 });
    if (!rows.length) break;
    for (const r of rows) giveBack(w, r, 0);
    await tx.updateMany({
      model: "billingUsage",
      where: [...where, { field: "operationId", operator: "in", value: rows.map((r) => r.operationId) }],
      update: { status: "expired" },
    });
    if (rows.length < 100) break;
  }
}

/* Concurrent first writes can race on the unique wallet owner in PostgreSQL.
 * Retry the rolled-back transaction once. Provider calls stay outside this boundary. */
export async function walletTransaction<T>(db: DBAdapter, run: (tx: Tx) => Promise<T>) {
  try {
    return await db.transaction(run);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "23505" ||
      !("table" in error) ||
      (error.table !== "billingWallets" && error.table !== "billingWelcomeCredits")
    )
      throw error;
    return db.transaction(run);
  }
}

export async function withWallet<T>(
  tx: Tx,
  userId: string,
  config: WalletConfig,
  action: (wallet: Wallet, now: Date) => T | Promise<T>,
) {
  const where = [{ field: "userId", value: identifier(userId) }];
  // UPDATE RETURNING locks an existing wallet until commit.
  let w = await tx.update<Wallet>({ model: "billingWallets", where, update: { touchedAt: config.now() } });
  if (!w) {
    w = await openingBalance(tx, userId, config);
    await tx.create({ model: "billingWallets", data: { ...w, touchedAt: config.now() } });
  }

  const now = config.now();
  if (w.reservedCredits) await expire(tx, w, now);
  await tx.deleteMany({
    model: "billingUsage",
    where: [
      ...where,
      { field: "status", operator: "ne", value: "pending" },
      { field: "createdAt", operator: "lte", value: new Date(+now - config.idempotencyMs) },
    ],
  });
  const previousPeriod = w.periodId;
  const result = await action(w, now);
  if (previousPeriod !== w.periodId) {
    w.creditsConsumed = 0;
    w.requestCount = 0;
  }
  const { periodId, periodExpiresAt, periodCredits, permanentCredits, reservedCredits, creditsConsumed, requestCount } = w;
  balance(w, now);
  signedAmount(periodCredits);
  signedAmount(permanentCredits);
  amount(reservedCredits, true);
  amount(creditsConsumed, true);
  amount(requestCount, true);
  await tx.update({
    model: "billingWallets",
    where,
    update: { periodId, periodExpiresAt, periodCredits, permanentCredits, reservedCredits, creditsConsumed, requestCount },
  });
  return result;
}
