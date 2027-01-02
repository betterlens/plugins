import type { DBAdapter, DBTransactionAdapter as Tx } from "better-auth";
import {
  balance,
  readBalance,
  walletTransaction,
  withWallet,
  type WalletConfig,
} from "./balance.js";
import {
  activatePeriod,
  payment,
  receiptOwner,
  type PackPurchase,
  type Period,
  type Refund,
} from "./payments.js";
import { amount, CreditError, identifier, operationId, type Wallet } from "./schema.js";
import { finish, reserve } from "./reservations.js";
import { endpoints } from "./endpoints.js";

export { CreditError, type Period, type Refund };
export type CreditBalance = ReturnType<typeof balance>;
export type CreditReceipt = Awaited<ReturnType<typeof reserve>>;

export interface CreditOptions {
  initialCredits?: number;
  idempotencyHours?: number;
  reservationTimeoutSeconds?: number;
  serviceToken?: string;
  now?: () => Date;
}

export function credits(options: CreditOptions = {}, recurring = false) {
  const { idempotencyHours = 24 } = options;
  const idempotencyMs = idempotencyHours * 3_600_000;
  if (
    !Number.isInteger(idempotencyHours) ||
    idempotencyHours < 1 ||
    !Number.isFinite(+new Date(idempotencyMs))
  )
    throw new RangeError("Invalid idempotencyHours");

  const config: WalletConfig = {
    recurring,
    idempotencyMs,
    reservationTimeoutMs: amount(options.reservationTimeoutSeconds ?? 900) * 1000,
    initialCredits: amount(options.initialCredits ?? 0, true),
    now: options.now ?? (() => new Date()),
  };
  if (config.reservationTimeoutMs > 86_400_000) throw new RangeError("Reservation timeout exceeds one day");
  let db: DBAdapter;
  function database() {
    if (!db) throw new Error("Initialize Better Auth before using credits");
    return db;
  }
  function use<T>(userId: string, fn: (tx: Tx, w: Wallet, now: Date) => Promise<T>) {
    return walletTransaction(database(), (tx) => withWallet(tx, userId, config, (w, now) => fn(tx, w, now)));
  }
  async function complete(userId: string, id: string, actual: number | null) {
    const key = operationId.parse(id);
    const result = await use(userId, (tx, w, now) => finish(tx, w, now, key, actual));
    if (!result) throw new CreditError("EXPIRED");
    return result;
  }

  // Provider I/O is only needed before a new spend or balance read, never under a wallet lock.
  async function spend(userId: string, id: string, units: number, direct: boolean, requestId?: string) {
    const key = operationId.parse(id);
    const group = requestId === undefined ? null : identifier(requestId);
    await config.refreshExpired?.(userId);
    return use(userId, (tx, w, now) => reserve(tx, w, now, key, units, config, direct, group));
  }
  const commands = {
    async balance(userId: string) {
      await config.refreshExpired?.(userId);
      return readBalance(database(), userId, config);
    },
    reserve: (userId: string, id: string, units: number, requestId?: string) =>
      spend(userId, id, units, false, requestId),
    consume: (userId: string, id: string, units: number, requestId?: string) =>
      spend(userId, id, units, true, requestId),
    settle: (userId: string, id: string, actual: number) => complete(userId, id, amount(actual, true)),
    release: (userId: string, id: string) => complete(userId, id, null),
    async packStats(userId: string, { days }: { days: number }) {
      const now = config.now();
      const since = new Date(+now - amount(days) * 86_400_000);
      if (!Number.isFinite(+since)) throw new RangeError("Invalid day range");
      // Gross purchases, including refunded packs. Period credits have no purchase date.
      const rows = await database().findMany<{ quantity: number; amount: number }>({
        model: "billingCreditPayments",
        where: [
          { field: "userId", value: identifier(userId) },
          { field: "purchasedAt", operator: "gt", value: since },
          { field: "purchasedAt", operator: "lte", value: now },
        ],
        limit: Number.MAX_SAFE_INTEGER,
      });
      return rows.reduce(
        (stats, row) => ({
          packs: stats.packs + row.quantity,
          credits: stats.credits + row.amount,
        }),
        { packs: 0, credits: 0 },
      );
    },
    purchase: (userId: string, reference: string, units: number, pack?: PackPurchase) =>
      use(userId, async (tx, w, now) => {
        const applied = await payment(tx, w, { reference, amount: units, pack });
        return { applied, ...balance(w, now) };
      }),
    renew: (userId: string, period: Period) =>
      use(userId, async (tx, w, now) => {
        const reference = identifier(period.id);
        amount(period.amount);
        if (!Number.isFinite(period.expiresAt.getTime())) throw new TypeError("Invalid expiration");
        if (period.expiresAt <= now || (w.periodExpiresAt && period.expiresAt < w.periodExpiresAt))
          return { applied: false, ...balance(w, now) };
        const applied = await payment(tx, w, { reference, amount: period.amount, periodId: reference });
        if (applied) await activatePeriod(tx, w, { id: reference, reference, expiresAt: period.expiresAt });
        return { applied, ...balance(w, now) };
      }),
    refund: (userId: string, refund: string | Refund) =>
      use(userId, async (tx, w, now) => {
        const change =
          typeof refund === "string"
            ? { reference: refund, refundAmount: 1, paymentAmount: 1, adjustedAt: +now }
            : refund;
        const applied = await payment(tx, w, change);
        return { applied, ...balance(w, now) };
      }),
  };
  return {
    config,
    project: (row: Parameters<typeof balance>[0]) => balance(row, config.now()),
    commands,
    endpoints: endpoints(commands, options.serviceToken),
    async refundReceipt(userId: string, adjustment: Refund & { existingOnly?: boolean }) {
      const owner = await receiptOwner(database(), adjustment, adjustment.existingOnly ? undefined : userId);
      if (owner) await commands.refund(owner, adjustment);
    },
    bind(adapter: DBAdapter) {
      if (db && db !== adapter) throw new Error("Create a billing instance per auth instance");
      db = adapter;
    },
  };
}
export type Credits = ReturnType<typeof credits>;
