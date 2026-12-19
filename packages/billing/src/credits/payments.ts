import type { DBTransactionAdapter as Tx } from "better-auth";
import { amount, CreditError, identifier, type Wallet } from "./schema.js";

export interface Period {
  id: string;
  amount: number;
  expiresAt: Date;
}

// The latest cumulative refund, expressed in the payment's own units. A full refund is 1/1.
export interface Refund {
  reference: string;
  refundAmount: number;
  paymentAmount: number;
  adjustedAt: number;
}

interface Receipt extends Refund {
  userId: string | null;
  periodId: string | null;
  pending: boolean;
  amount: number;
}

// A refund belongs to the original receipt, even if the provider now reports another account.
export async function receiptOwner(db: Tx, adjustment: Refund, fallback?: string) {
  const receipt = await db.findOne<{ userId: string | null }>({
    model: "billingCreditPayments",
    where: [{ field: "reference", value: identifier(adjustment.reference) }],
  });
  return receipt ? receipt.userId : fallback;
}

export interface PackPurchase {
  packId: string;
  quantity: number;
  purchasedAt: Date;
}

interface Purchase {
  pack?: PackPurchase;
  reference: string;
  amount: number | null;
  periodId?: string;
  ifClaimed?: "access-only";
}

function refunded(credit: number, payment: Pick<Refund, "refundAmount" | "paymentAmount">) {
  return Number((BigInt(credit) * BigInt(payment.refundAmount)) / BigInt(payment.paymentAmount));
}

/*
 * Apply purchases and refunds to a single receipt, in either arrival order.
 * A refund that arrives first records the adjustment without debiting the wallet.
 */
export async function payment(tx: Tx, w: Wallet, change: Purchase | Refund) {
  const reference = identifier(change.reference);
  const where = [{ field: "reference", value: reference }];
  const old = await tx.findOne<Receipt>({ model: "billingCreditPayments", where });
  if (old && old.userId !== w.userId) {
    if ("ifClaimed" in change && change.ifClaimed === "access-only") return false;
    throw new CreditError("CONFLICT");
  }
  const receipt = old ?? {
    amount: 0,
    pending: false,
    periodId: null,
    refundAmount: 0,
    paymentAmount: 1,
    adjustedAt: 0,
  };

  const pack = "pack" in change ? change.pack : undefined;
  let applied = true;
  if ("refundAmount" in change) {
    const { refundAmount, paymentAmount, adjustedAt } = change;
    if (amount(refundAmount, true) > amount(paymentAmount)) throw new RangeError("Invalid refund");
    if (amount(adjustedAt, true) < receipt.adjustedAt) return false;
    applied = !old || receipt.refundAmount !== refundAmount || receipt.paymentAmount !== paymentAmount;
    if (!applied && receipt.adjustedAt === adjustedAt) return false;
    // Apply only the change in the cumulative refund, even if the balance goes negative.
    const delta = refunded(receipt.amount, change) - refunded(receipt.amount, receipt);
    if (!receipt.periodId) w.permanentCredits -= delta;
    else if (!receipt.pending && receipt.periodId === w.periodId) w.periodCredits -= delta;
    Object.assign(receipt, { refundAmount, paymentAmount, adjustedAt });
  } else {
    const periodId = change.periodId === undefined ? null : identifier(change.periodId);
    // A verified payment can precede the subscriber lookup that determines its allowance.
    const units = change.amount === null && periodId ? 0 : amount(change.amount ?? 0);
    if (receipt.amount || receipt.periodId) {
      if (receipt.periodId !== periodId || (units && receipt.amount && receipt.amount !== units))
        throw new CreditError("CONFLICT");
      return false;
    }
    receipt.amount = units;
    receipt.periodId = periodId;
    receipt.pending = periodId !== null;
    if (!periodId) w.permanentCredits += units - refunded(units, receipt);
  }
  if (old) {
    const { amount, pending, periodId, refundAmount, paymentAmount, adjustedAt } = receipt;
    await tx.update({
      model: "billingCreditPayments",
      where,
      update: { amount, pending, periodId, refundAmount, paymentAmount, adjustedAt, ...pack },
    });
  } else
    await tx.create({
      model: "billingCreditPayments",
      data: { ...receipt, ...pack, reference, userId: w.userId },
    });
  return applied;
}

// Rechecking the same period only updates its deadline. A new allowance requires an unused receipt.
export async function activatePeriod(
  tx: Tx,
  w: Wallet,
  period?: Pick<Period, "id" | "expiresAt"> & { planUnits?: number },
) {
  w.periodExpiresAt = null;
  if (!period) return;
  if (period.id !== w.periodId) {
    const where = [
      { field: "userId", value: w.userId },
      { field: "periodId", value: identifier(period.id) },
      { field: "pending", value: true },
    ];
    const receipt = await tx.findOne<Receipt>({ model: "billingCreditPayments", where });
    if (!receipt) return;
    const units = receipt.amount || period.planUnits || 0;
    await tx.update({
      model: "billingCreditPayments",
      where,
      update: { pending: false, amount: units },
    });
    w.periodId = period.id;
    w.periodCredits = units - refunded(units, receipt);
  }
  w.periodExpiresAt = period.expiresAt;
}
