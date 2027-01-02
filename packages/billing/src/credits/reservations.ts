import type { DBTransactionAdapter as Tx } from "better-auth";
import { periodKey, type StoredPeriod } from "../subscriptions/periods.js";
import { balance, giveBack, type WalletConfig } from "./balance.js";
import { amount, CreditError, type Reservation, type Wallet } from "./schema.js";

function key(w: Wallet, id: string) {
  return [
    { field: "userId", value: w.userId },
    { field: "operationId", value: id },
  ];
}

function receipt(w: Wallet, r: Reservation, replayed: boolean, now: Date) {
  return {
    operationId: r.operationId,
    status: r.status,
    consumed: r.consumed,
    expiresAt: r.expiresAt,
    replayed,
    ...balance(w, now),
  };
}

// The wallet lock serializes settlements, even when steps finish out of order.
async function recordUsage(tx: Tx, w: Wallet, r: Reservation, consumed: number) {
  if (!consumed) return;
  const counted =
    r.requestId &&
    (await tx.findOne({
      model: "billingUsage",
      select: ["id"],
      where: [
        { field: "userId", value: w.userId },
        { field: "requestId", value: r.requestId },
        { field: "periodId", value: r.periodId },
        { field: "consumed", operator: "gt", value: 0 },
      ],
    }));
  if (r.periodId === w.periodId) {
    w.creditsConsumed += consumed;
    if (!counted) w.requestCount++;
  } else if (r.periodId) {
    const where = periodKey(w.userId, r.periodId);
    const model = "billingPeriods";
    const original = await tx.findOne<StoredPeriod>({ model, where });
    if (original)
      await tx.update({
        model,
        where,
        update: {
          creditsConsumed: original.creditsConsumed + consumed,
          requestCount: original.requestCount + (counted ? 0 : 1),
        },
      });
  }
}

export async function reserve(
  tx: Tx,
  w: Wallet,
  now: Date,
  id: string,
  units: number,
  config: WalletConfig,
  direct: boolean,
  requestId: string | null,
) {
  amount(units);
  const old = await tx.findOne<Reservation>({ model: "billingUsage", where: key(w, id) });
  if (old) {
    if (
      old.requestId !== requestId ||
      old.periodReserved + old.permanentReserved !== units ||
      (direct && (old.status !== "settled" || old.consumed !== units))
    )
      throw new CreditError("CONFLICT");
    return receipt(w, old, true, now);
  }

  // The first 48 bits of a UUIDv7 give its creation time in Unix milliseconds.
  const issuedAt = Number.parseInt(id.slice(0, 13).replace("-", ""), 16);
  if (issuedAt > +now) throw new CreditError("OPERATION_IN_FUTURE");
  if (+now - issuedAt >= config.idempotencyMs) throw new CreditError("OPERATION_EXPIRED");

  const funds = balance(w, now);
  if (units > funds.available) throw new CreditError("INSUFFICIENT_CREDITS");
  const periodReserved = Math.min(units, Math.max(0, funds.periodCredits));
  const permanentReserved = units - periodReserved;
  w.periodCredits -= periodReserved;
  w.permanentCredits -= permanentReserved;
  if (!direct) w.reservedCredits += units;
  const row: Reservation = {
    userId: w.userId,
    operationId: id,
    requestId,
    periodId: w.periodId,
    periodReserved,
    permanentReserved,
    status: direct ? "settled" : "pending",
    consumed: direct ? units : 0,
    createdAt: now,
    expiresAt: new Date(+now + config.reservationTimeoutMs),
  };
  if (direct) await recordUsage(tx, w, row, units);
  await tx.create({ model: "billingUsage", data: row });
  return receipt(w, row, false, now);
}

export async function finish(tx: Tx, w: Wallet, now: Date, id: string, actual: number | null) {
  const where = key(w, id);
  const r = await tx.findOne<Reservation>({ model: "billingUsage", where });
  if (!r) throw new CreditError("UNKNOWN_RESERVATION");
  const status = actual === null ? "released" : "settled";
  const consumed = amount(actual ?? 0, true);
  // Return an error value so lazy expiration commits before rejecting late settlement.
  if (r.status === "expired") return null;
  if (r.status !== "pending") {
    if (r.status !== status || r.consumed !== consumed) throw new CreditError("CONFLICT");
    return receipt(w, r, true, now);
  }
  const held = r.periodReserved + r.permanentReserved;
  await giveBack(tx, w, r, Math.min(consumed, held), now);
  if (consumed > held) {
    const excess = consumed - held;
    const monthly = r.periodId === w.periodId ? Math.max(0, balance(w, now).periodCredits) : 0;
    const fromPeriod = Math.min(monthly, excess);
    w.periodCredits -= fromPeriod;
    w.permanentCredits -= excess - fromPeriod;
  }
  await recordUsage(tx, w, r, consumed);
  await tx.update({ model: "billingUsage", where, update: { status, consumed } });
  return receipt(w, { ...r, status, consumed }, false, now);
}
