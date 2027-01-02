import { accountKey } from "../accounts.js";
import { periodKey, type StoredPeriod } from "../subscriptions/periods.js";
import type { DBTransactionAdapter as Tx } from "better-auth";
import { amount, CreditError, identifier } from "./schema.js";

export interface Period {
  id: string;
  amount: number;
  startsAt?: Date;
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
  amount: number;
}

// A refund belongs to the original receipt, even if the provider now reports another account.
export async function receiptOwner(db: Tx, adjustment: Refund, fallback?: string) {
  const receipt = await db.findOne<{ userId: string | null }>({
    model: "billingPayments",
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
  amount: number;
  periodId?: string;
  ifClaimed?: "access-only";
}

function refunded(credit: number, payment: Pick<Refund, "refundAmount" | "paymentAmount">) {
  return Number((BigInt(credit) * BigInt(payment.refundAmount)) / BigInt(payment.paymentAmount));
}

/* Each reference funds one pack or period, including when a refund arrives first. */
const model = "billingPayments";
export async function payment(tx: Tx, userId: string, purchase: Purchase) {
  const reference = identifier(purchase.reference);
  const where = [{ field: "reference", value: reference }];
  const old = await tx.findOne<Receipt>({ model, where });
  if (old && old.userId !== userId) {
    if (purchase.ifClaimed) return false;
    throw new CreditError("CONFLICT");
  }
  const periodId = purchase.periodId ? identifier(purchase.periodId) : null;
  const units = amount(purchase.amount, !!periodId);
  if (old && (old.amount || old.periodId)) {
    if (old.periodId !== periodId || (old.amount !== units && !purchase.ifClaimed))
      throw new CreditError("CONFLICT");
    return false;
  }
  const data = { amount: units, periodId, ...purchase.pack };
  if (old) await tx.update({ model, where, update: data });
  else
    await tx.create({
      model,
      data: { ...data, reference, userId, refundAmount: 0, paymentAmount: 1, adjustedAt: 0 },
    });
  return { credits: units - (old ? refunded(units, old) : 0) };
}

export async function periodReceipt(tx: Tx, userId: string, periodId: string) {
  const receipt = await tx.findOne<Receipt>({ model, where: periodKey(userId, periodId) });
  if (!receipt) return null;
  return {
    quota: receipt.amount,
    periodCredits: receipt.amount - refunded(receipt.amount, receipt),
    refunded: receipt.refundAmount === receipt.paymentAmount,
  };
}

/* Adjust the original period, even when it is still in the future or already closed. */
export async function refundPayment(tx: Tx, userId: string, change: Refund, now: Date) {
  const { reference, paymentAmount, refundAmount, adjustedAt } = change;
  const where = [{ field: "reference", value: identifier(reference) }];
  if (amount(refundAmount, true) > amount(paymentAmount)) throw new RangeError("Invalid refund");
  amount(adjustedAt, true);
  const old = await tx.findOne<Receipt>({ model, where });
  if (!old) {
    await tx.create({
      model,
      data: { userId, reference, amount: 0, paymentAmount, refundAmount, adjustedAt },
    });
    return true;
  }
  if (old.userId !== userId) throw new CreditError("CONFLICT");
  if (adjustedAt < old.adjustedAt) return false;
  const changed = old.refundAmount !== refundAmount || old.paymentAmount !== paymentAmount;
  if (!changed && adjustedAt === old.adjustedAt) return false;
  await tx.update({ model, where, update: { paymentAmount, refundAmount, adjustedAt } });
  const delta = refunded(old.amount, change) - refunded(old.amount, old);
  if (old.periodId) {
    const where = periodKey(userId, old.periodId);
    const row = await tx.findOne<StoredPeriod>({ model: "billingPeriods", where });
    if (row && row.quota != null && (row.quota || !old.amount)) {
      // Only a refund can disable a future grant before its start.
      const future = row.startsAt > now;
      const revoke = refundAmount === paymentAmount && (future || reference.startsWith("rc:"));
      const restore = future && old.refundAmount === old.paymentAmount && refundAmount < paymentAmount;
      await tx.update({
        model: "billingPeriods",
        where,
        update: {
          periodCredits: row.periodCredits - delta,
          ...((revoke || restore) && { enabled: restore }),
        },
      });
    }
  } else if (delta) {
    const where = accountKey(userId);
    const account = await tx.findOne<{ permanentCredits: number }>({ model: "billingAccounts", where });
    await tx.update({
      model: "billingAccounts",
      where,
      update: { permanentCredits: account!.permanentCredits - delta },
    });
  }
  return changed;
}
