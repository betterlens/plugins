import type { BetterAuthOptions, BetterAuthPlugin, DBAdapter } from "better-auth";
import type { StoredPeriod } from "../packages/billing/src/subscriptions/periods.js";

/*
 * Offline conversion only. Read a frozen 0.3/0.4 snapshot and write a migrated
 * copy. Never ask a provider for evidence while holding the target transaction.
 */
type Wallet = Pick<StoredPeriod, "userId" | "periodCredits" | "creditsConsumed" | "requestCount"> & {
  periodId: string | null;
  periodExpiresAt: Date | null;
  permanentCredits: number;
  reservedCredits: number;
  touchedAt: Date;
};
type Account = Pick<StoredPeriod, "userId" | "subscriptionId" | "subscriptionSource" | "plan"> & {
  id: string;
  planExpiresAt: Date | null;
};
type Receipt = {
  id: string;
  userId: string | null;
  reference: string;
  periodId: string | null;
  pending: boolean;
  amount: number;
  packId: string | null;
  quantity: number | null;
  purchasedAt: Date | null;
  adjustedAt: number;
  refundAmount: number;
  paymentAmount: number;
};

export async function convertBilling<T extends BetterAuthOptions>(
  source: Pick<DBAdapter, "findMany">,
  schema: NonNullable<BetterAuthPlugin["schema"]>,
  target: DBAdapter<T>,
  at: Date,
  verified: readonly Pick<
    StoredPeriod,
    "userId" | "periodId" | "startsAt" | "plan" | "subscriptionId"
  >[] = [],
) {
  const subscriptions = !!schema.billingAccounts?.fields.plan;
  const read = <T>(model: string) => source.findMany<T>({ model, limit: Number.MAX_SAFE_INTEGER });
  const accounts = subscriptions ? await read<Account>("billingAccounts") : [];
  const wallets = schema.billingWallets ? await read<Wallet>("billingWallets") : [];
  const receipts = schema.billingCreditPayments ? await read<Receipt>("billingCreditPayments") : [];
  const byOwner = new Map(wallets.map((w) => [w.userId, w]));
  const byUser = new Map(accounts.map((a) => [a.userId, a]));
  const byPeriod = new Map(receipts.filter((r) => r.periodId).map((r) => [r.periodId, r]));
  const evidence = new Map(verified.map((v) => [v.userId, v]));
  if (verified.length !== evidence.size || !Number.isFinite(+at)) throw Error("Invalid cutover");
  if (receipts.some((r) => r.pending && r.userId))
    throw Error("Resolve pending purchases against provider records before conversion");

  await target.transaction(async (tx) => {
    if ((await tx.count({ model: "billingPeriods" })) || (await tx.count({ model: "billingPayments" })))
      throw Error("Expected empty target periods and payments");

    /* Subscription periods need their real dates and paid product. The old
     * account stored only the displayed plan and expiry, including trials. */
    for (const a of accounts) {
      if (!a.planExpiresAt || a.planExpiresAt <= at || a.plan === "free") continue;
      const w = byOwner.get(a.userId);
      const fact = evidence.get(a.userId);
      // A local grant carries access only. Keep its original expiry without fabricating a purchase.
      if (a.id && a.subscriptionSource === null && a.subscriptionId === null && !w?.periodId && !fact) {
        await tx.create({
          model: "billingPeriods",
          data: {
            userId: a.userId,
            periodId: a.id,
            plan: a.plan,
            startsAt: at,
            endsAt: a.planExpiresAt,
            enabled: true,
          },
        });
        continue;
      }
      if (
        !fact ||
        !a.subscriptionSource ||
        !a.subscriptionId ||
        fact.subscriptionId !== a.subscriptionId ||
        !fact.periodId ||
        !fact.plan ||
        !Number.isFinite(+fact.startsAt) ||
        fact.startsAt > at
      )
        throw Error("Missing verified subscription at cutover");
      if (w?.periodId && (w.periodId !== fact.periodId || w.periodExpiresAt?.getTime() !== +a.planExpiresAt))
        throw Error("Reconcile mismatched subscription and credit dates");
      if (!w?.periodId)
        await tx.create({
          model: "billingPeriods",
          data: {
            ...fact,
            plan: a.plan,
            subscriptionSource: a.subscriptionSource,
            endsAt: a.planExpiresAt,
            enabled: true,
          },
        });
    }

    /* Preserve debited balances, including outstanding reservations. Never
     * calculate money from usage history or grant the quota again. */
    for (const w of wallets) {
      const account = byUser.get(w.userId);
      const counters = { creditsConsumed: w.creditsConsumed ?? 0, requestCount: w.requestCount ?? 0 };
      const funds = {
        userId: w.userId,
        touchedAt: w.touchedAt,
        permanentCredits: w.permanentCredits,
        reservedCredits: w.reservedCredits,
        openingCredits: w.periodId ? 0 : w.periodCredits,
        ...(!w.periodId && counters),
      };
      const where = [{ field: "userId", value: w.userId }];
      if (await tx.findOne({ model: "billingAccounts", where }))
        await tx.update({ model: "billingAccounts", where, update: funds });
      else await tx.create({ model: "billingAccounts", data: funds });
      if (!w.periodId) continue;
      if (!w.periodExpiresAt) throw Error("Reconcile suspended credit periods before conversion");
      if (w.periodExpiresAt <= at) continue;
      const original = byPeriod.get(w.periodId);
      const fact = evidence.get(w.userId);
      if (
        !original ||
        original.userId !== w.userId ||
        (subscriptions &&
          (!fact ||
            w.periodId !== fact.periodId ||
            !account?.planExpiresAt ||
            account.planExpiresAt <= at ||
            account.plan === "free"))
      )
        throw Error("Missing original payment or verified term");
      await tx.create({
        model: "billingPeriods",
        data: {
          userId: w.userId,
          periodId: w.periodId,
          subscriptionSource: account?.subscriptionSource,
          subscriptionId: account?.subscriptionId,
          plan: account?.plan,
          startsAt: fact?.startsAt ?? at,
          endsAt: w.periodExpiresAt,
          enabled: true,
          quota: original.amount,
          periodCredits: w.periodCredits,
          ...counters,
        },
      });
    }
    for (const { id: _id, packId, pending: _, ...r } of receipts) {
      const fact = r.userId && evidence.get(r.userId);
      const productId = fact && fact.periodId === r.periodId ? fact.plan : packId;
      await tx.create({ model: "billingPayments", data: { ...r, productId } });
    }
  });
}
