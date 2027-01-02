import { currentPeriod, periodKey, type StoredPeriod } from "../subscriptions/periods.js";
import { accountKey } from "../accounts.js";
import { createHash } from "node:crypto";
import type { DBAdapter, DBTransactionAdapter as Tx } from "better-auth";
import { amount, CreditError, signedAmount, type Reservation, type Wallet } from "./schema.js";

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
export async function giveBack(tx: Tx, w: Wallet, r: Reservation, used: number, now: Date) {
  w.reservedCredits -= r.periodReserved + r.permanentReserved;
  const unused = Math.max(0, r.periodReserved - used);
  if (unused && r.periodId === w.periodId) {
    if (r.periodId || !(await startedGrants(tx, [w.userId], now)).length) w.periodCredits += unused;
  } else if (r.periodId && unused) {
    // Suspended access may resume. Only its original period can recover this hold.
    const where = periodKey(w.userId, r.periodId);
    const original = await tx.findOne<StoredPeriod>({ model: "billingPeriods", where });
    if (original?.quota)
      await tx.update({
        model: "billingPeriods",
        where,
        update: { periodCredits: original.periodCredits + unused },
      });
  }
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
    where: [
      { field: "userId", value: userId },
      { field: "providerId", operator: "ne", value: "credential" },
    ],
    select: ["providerId", "accountId"],
  });
  const identities = accounts.map(({ providerId, accountId }) => providerId + ":" + accountId);
  if (!identities.length) identities.push("email:" + email.trim().toLowerCase());
  let eligible = true;
  for (const identity of identities.sort()) {
    const identityHash = createHash("sha256").update(identity).digest("hex");
    const model = "billingWelcomeCredits";
    if (await db.findOne({ model, where: [{ field: "identityHash", value: identityHash }] }))
      eligible = false;
    else await db.create({ model, data: { identityHash } });
  }
  return eligible;
}

export interface Funds {
  userId: string;
  openingCredits: number | null;
  permanentCredits: number;
  reservedCredits: number;
  creditsConsumed: number;
  requestCount: number;
}

/* An early first payment must not erase the welcome balance before
 * its start or let it reappear if the entire first term passed offline.
 * Check only accounts still carrying that allowance, in one dashboard batch. */
function startedGrants(db: Tx, users: string[], now: Date) {
  return db.findMany<{ userId: string }>({
    model: "billingPeriods",
    select: ["userId"],
    where: [
      { field: "userId", operator: "in", value: users },
      { field: "quota", operator: "gt", value: 0 },
      { field: "startsAt", operator: "lte", value: now },
      { field: "enabled", value: true },
    ],
    limit: users.length === 1 ? 1 : Number.MAX_SAFE_INTEGER,
  });
}

export async function expireOpening(db: Tx, accounts: Funds[], now: Date) {
  const opening = accounts.filter((a) => a.openingCredits);
  if (!opening.length) return;
  const grants = await startedGrants(
    db,
    opening.map((a) => a.userId),
    now,
  );
  const replaced = new Set(grants.map((g) => g.userId));
  for (const a of opening) {
    if (replaced.has(a.userId)) a.openingCredits = a.creditsConsumed = a.requestCount = 0;
  }
}

export function assemble(
  account: Funds,
  period?: Pick<
    StoredPeriod,
    "quota" | "periodId" | "endsAt" | "periodCredits" | "creditsConsumed" | "requestCount"
  > | null,
): Wallet {
  const funded = period?.quota != null ? period : null;
  return {
    userId: account.userId,
    permanentCredits: account.permanentCredits,
    reservedCredits: account.reservedCredits,
    periodId: funded?.periodId ?? null,
    periodExpiresAt: funded?.endsAt ?? null,
    periodCredits: funded?.periodCredits ?? account.openingCredits ?? 0,
    creditsConsumed: funded?.creditsConsumed ?? account.creditsConsumed,
    requestCount: funded?.requestCount ?? account.requestCount,
  };
}

async function initialFunds(db: Tx, userId: string, config: WalletConfig) {
  const owner = await db.findOne<{ email: string }>({
    model: "user",
    where: [{ field: "id", value: userId }],
    select: ["email"],
  });
  if (!owner) throw new CreditError("UNKNOWN_USER");
  const opening =
    config.initialCredits && (await claimWelcome(db, userId, owner.email)) ? config.initialCredits : 0;
  return {
    userId,
    openingCredits: config.recurring ? opening : 0,
    permanentCredits: config.recurring ? 0 : opening,
    reservedCredits: 0,
    creditsConsumed: 0,
    requestCount: 0,
  };
}

export async function readBalance(db: DBAdapter, userId: string, config: WalletConfig) {
  const now = config.now();
  const due = await db.findOne({ model: "billingUsage", where: overdue(userId, now) });
  const account = await db.findOne<Funds>({ model: "billingAccounts", where: accountKey(userId) });
  if (!account && !config.initialCredits)
    return balance(assemble(await initialFunds(db, userId, config)), now);
  if (!due && account && account.openingCredits != null) {
    const period = await currentPeriod(db, userId, now);
    // One debit can change both rows. Validate the first read after reading
    // the second, and fall back to the normal account lock only on contention.
    const stable = await db.findOne({
      model: "billingAccounts",
      select: ["id"],
      where: [
        ...accountKey(userId),
        { field: "permanentCredits", value: account.permanentCredits },
        { field: "reservedCredits", value: account.reservedCredits },
        { field: "openingCredits", value: account.openingCredits },
      ],
    });
    if (stable) {
      if (!period?.quota) await expireOpening(db, [account], now);
      return balance(assemble(account, period), now);
    }
  }
  return walletTransaction(db, async (tx) =>
    withWallet(tx, await lockFunds(tx, userId, config), config, balance),
  );
}

async function expire(tx: Tx, w: Wallet, now: Date) {
  const where = overdue(w.userId, now);
  for (;;) {
    const rows = await tx.findMany<Reservation>({ model: "billingUsage", where, limit: 100 });
    if (!rows.length) break;
    for (const r of rows) await giveBack(tx, w, r, 0, now);
    await tx.updateMany({
      model: "billingUsage",
      where: [...where, { field: "operationId", operator: "in", value: rows.map((r) => r.operationId) }],
      update: { status: "expired" },
    });
    if (rows.length < 100) break;
  }
}

/* Concurrent first writes can race on the unique account owner in PostgreSQL.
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
      (error.table !== "billingAccounts" && error.table !== "billingWelcomeCredits")
    )
      throw error;
    return db.transaction(run);
  }
}

/* Serialize all credit writes on the account, including first use after checkout. */
export async function lockFunds(tx: Tx, userId: string, config: WalletConfig) {
  const where = accountKey(userId);
  const touchedAt = config.now();
  const account = await tx.update<Funds>({ model: "billingAccounts", where, update: { touchedAt } });
  if (account && account.openingCredits != null) return account;
  const funds = await initialFunds(tx, userId, config);
  if (account) await tx.update({ model: "billingAccounts", where, update: funds });
  else await tx.create({ model: "billingAccounts", data: { ...funds, touchedAt } });
  return funds;
}

export async function withWallet<T>(
  tx: Tx,
  account: Funds,
  config: WalletConfig,
  action: (wallet: Wallet, now: Date) => T | Promise<T>,
) {
  const { userId } = account;
  const now = config.now();
  const period = await currentPeriod(tx, userId, now);
  if (!period?.quota) await expireOpening(tx, [account], now);
  const w = assemble(account, period);
  if (w.reservedCredits) await expire(tx, w, now);
  await tx.deleteMany({
    model: "billingUsage",
    where: [
      ...accountKey(userId),
      { field: "status", operator: "ne", value: "pending" },
      { field: "createdAt", operator: "lte", value: new Date(+now - config.idempotencyMs) },
    ],
  });
  const result = await action(w, now);
  const { periodId, periodCredits, permanentCredits, reservedCredits, creditsConsumed, requestCount } = w;
  balance(w, now);
  signedAmount(periodCredits);
  signedAmount(permanentCredits);
  amount(reservedCredits, true);
  amount(creditsConsumed, true);
  amount(requestCount, true);
  const usage = { creditsConsumed, requestCount };
  if (periodId)
    await tx.update({
      model: "billingPeriods",
      where: periodKey(userId, periodId),
      update: { periodCredits, ...usage },
    });
  await tx.update({
    model: "billingAccounts",
    where: accountKey(userId),
    update: {
      permanentCredits,
      reservedCredits,
      ...(periodId
        ? { openingCredits: period?.quota ? 0 : account.openingCredits }
        : { openingCredits: periodCredits, ...usage }),
    },
  });
  return result;
}
