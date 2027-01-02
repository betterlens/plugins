import { accountKey } from "../accounts.js";
import { activeAt, savePeriod, currentPeriod } from "../subscriptions/periods.js";
import type { DBAdapter, DBTransactionAdapter as Tx } from "better-auth";
import {
  balance,
  readBalance,
  expireOpening,
  type Funds,
  lockFunds,
  assemble,
  walletTransaction,
  withWallet,
  type WalletConfig,
} from "./balance.js";
import {
  refundPayment,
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
    return walletTransaction(database(), async (tx) => {
      const account = await lockFunds(tx, userId, config);
      return withWallet(tx, account, config, (w, now) => fn(tx, w, now));
    });
  }
  async function complete(userId: string, id: string, actual: number | null) {
    const key = operationId.parse(id);
    const result = await use(userId, (tx, w, now) => finish(tx, w, now, key, actual));
    if (!result) throw new CreditError("EXPIRED");
    return result;
  }

  async function spend(userId: string, id: string, units: number, direct: boolean, requestId?: string) {
    const key = operationId.parse(id);
    const group = requestId === undefined ? null : identifier(requestId);
    return use(userId, (tx, w, now) => reserve(tx, w, now, key, units, config, direct, group));
  }
  function adjust(userId: string, apply: (tx: Tx, now: Date) => Promise<boolean>) {
    return walletTransaction(database(), async (tx) => {
      await lockFunds(tx, userId, config);
      const applied = await apply(tx, config.now());
      // A refund may have changed the permanent balance under the existing lock.
      const account = await tx.findOne<Funds>({ model: "billingAccounts", where: accountKey(userId) });
      return withWallet(tx, account!, config, (w, now) => ({ applied, ...balance(w, now) }));
    });
  }
  const commands = {
    async balance(userId: string) {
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
        model: "billingPayments",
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
        const grant = await payment(tx, userId, { reference, amount: units, pack });
        if (grant) w.permanentCredits += grant.credits;
        return { applied: !!grant, ...balance(w, now) };
      }),
    renew: (userId: string, period: Period) =>
      adjust(userId, async (tx, now) => {
        const periodId = identifier(period.id);
        const startsAt = period.startsAt ?? now;
        const endsAt = period.expiresAt;
        const quota = amount(period.amount);
        if (!Number.isFinite(+startsAt) || !Number.isFinite(+endsAt))
          throw new TypeError("Invalid expiration");
        if (endsAt <= now || endsAt <= startsAt) return false;
        const current = await currentPeriod(tx, userId, now);
        if (!period.startsAt && current && endsAt < current.endsAt) return false;
        const grant = await payment(tx, userId, { reference: periodId, amount: quota, periodId });
        if (!grant) return false;
        return savePeriod(tx, {
          userId,
          periodId,
          startsAt,
          endsAt,
          quota,
          periodCredits: grant.credits,
          subscriptionSource: null,
          subscriptionId: null,
          plan: null,
        });
      }),
    refund: (userId: string, refund: string | Refund) =>
      adjust(userId, (tx, now) =>
        refundPayment(
          tx,
          userId,
          typeof refund === "string"
            ? { reference: refund, refundAmount: 1, paymentAmount: 1, adjustedAt: +now }
            : refund,
          now,
        ),
      ),
  };
  return {
    config,
    project: {
      active: () => activeAt(config.now()),
      expireOpening: (accounts: Funds[]) => expireOpening(database(), accounts, config.now()),
      balance: (...args: Parameters<typeof assemble>) => {
        const w = assemble(...args);
        return {
          ...balance(w, config.now()),
          creditsConsumed: w.creditsConsumed,
          requestCount: w.requestCount,
        };
      },
    },
    commands,
    endpoints: endpoints(commands, options.serviceToken),
    async refundReceipt(userId: string, adjustment: Refund & { existingOnly?: boolean }) {
      const owner = await receiptOwner(database(), adjustment, adjustment.existingOnly ? undefined : userId);
      if (!owner) return "no_matching_payment";
      if (!(await commands.refund(owner, adjustment)).applied) return "unchanged_refund";
    },
    bind(adapter: DBAdapter) {
      if (db && db !== adapter) throw new Error("Create a billing instance per auth instance");
      db = adapter;
    },
  };
}
export type Credits = ReturnType<typeof credits>;
