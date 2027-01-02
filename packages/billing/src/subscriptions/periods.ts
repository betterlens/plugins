import type { DBTransactionAdapter as Tx } from "better-auth";
import { accountKey } from "../accounts.js";
import type { Platform } from "./ownership.js";

export interface StoredPeriod {
  userId: string;
  periodId: string;
  subscriptionId: string | null;
  subscriptionSource: Platform | null;
  plan: string | null;
  startsAt: Date;
  endsAt: Date;
  enabled: boolean;
  quota: number | null;
  periodCredits: number;
  creditsConsumed: number;
  requestCount: number;
}

/* Dates alone switch periods. Reads never advance state or call a provider. */
export function activeAt(now: Date) {
  return [
    { field: "enabled", value: true },
    { field: "startsAt", operator: "lte" as const, value: now },
    { field: "endsAt", operator: "gt" as const, value: now },
  ];
}

export function currentPeriod(db: Tx, userId: string, now: Date) {
  return db.findOne<StoredPeriod>({
    model: "billingPeriods",
    where: [...accountKey(userId), ...activeAt(now)],
  });
}

export function periodKey(userId: string, periodId: string) {
  return [...accountKey(userId), { field: "periodId", value: periodId }];
}

/* The caller holds the account lock. A replacement closes its predecessor at
 * the effective start. A later period already on file bounds the new one. */
export async function savePeriod(
  tx: Tx,
  next: Omit<StoredPeriod, "creditsConsumed" | "requestCount" | "enabled">,
  previous: StoredPeriod | null = null,
  enabled = true,
) {
  const { userId, periodId, startsAt } = next;
  const model = "billingPeriods";
  const where = periodKey(userId, periodId);
  const other = [
    ...accountKey(userId),
    { field: "enabled", value: true },
    { field: "periodId", operator: "ne" as const, value: periodId },
  ];
  const [later] = await tx.findMany<StoredPeriod>({
    model,
    where: [...other, { field: "startsAt", operator: "gt", value: startsAt }],
    sortBy: { field: "startsAt", direction: "asc" },
    limit: 1,
  });
  if (later && later.startsAt < next.endsAt) next.endsAt = later.startsAt;
  await tx.updateMany({
    model,
    where: [
      ...other,
      { field: "startsAt", operator: "lte", value: startsAt },
      { field: "endsAt", operator: "gt", value: startsAt },
    ],
    update: { endsAt: startsAt },
  });
  if (!previous) {
    await tx.create({ model, data: { ...next, enabled, creditsConsumed: 0, requestCount: 0 } });
    return true;
  }
  const fund = previous.quota == null && next.quota != null;
  if (
    !fund &&
    previous.enabled === enabled &&
    previous.plan === next.plan &&
    +previous.startsAt === +next.startsAt &&
    +previous.endsAt === +next.endsAt
  )
    return false;
  await tx.update({
    model,
    where,
    update: {
      enabled,
      plan: next.plan,
      startsAt: next.startsAt,
      endsAt: next.endsAt,
      ...(fund && { quota: next.quota, periodCredits: next.periodCredits }),
    },
  });
  return true;
}
