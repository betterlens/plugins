import { activeAt, currentPeriod, savePeriod, periodKey, type StoredPeriod } from "./periods.js";
import type { DBAdapter, DBTransactionAdapter as Tx, InternalLogger } from "better-auth";
import { createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import type { Catalog, Provider } from "../catalog.js";
import { existingSubscription, type checkouts, type BillingProvider } from "../payments/checkout.js";
import { providerFor, resolveSubscription, type Platform } from "./ownership.js";
import { accountKey, ensureAccount } from "../accounts.js";
import { CreditError } from "../credits/schema.js";
import { refundPayment, payment, periodReceipt, receiptOwner, type Refund } from "../credits/payments.js";
import { walletTransaction, lockFunds } from "../credits/balance.js";
import type { Credits } from "../credits/index.js";

export interface PaidPeriod<P extends string> {
  id: string;
  reference?: string;
  paidPlan?: P;
  ifClaimed?: "access-only";
  change?: boolean;
}

type PlanRefund = Refund & { existingOnly?: boolean };
type StoredPlan = { plan: string; planExpiresAt: Date; subscriptionSource: Platform | null };

interface Subscription<P extends string> {
  source: Platform;
  subscriptionId: string;
  conflict?: Platform;
  invoice?: PaidPeriod<P>;
  startsAt?: Date;
  plan: P;
  expiresAt: Date;
  period?: PaidPeriod<P>;
}

export type PlanSnapshot<P extends string> =
  | Subscription<P>
  | { blocked: Platform; conflict?: Platform; invoice?: PaidPeriod<P>; expiredAt?: Date }
  | { refund: PlanRefund }
  | { ignored: true; reason?: string }
  | { retry: true; invoice?: PaidPeriod<P> };

export type PlanSync<P extends string> = ReturnType<typeof plans<P>>;

export type RegisteredProviders<P extends string> = Partial<
  Record<
    Provider,
    BillingProvider & {
      read(userId: string): Promise<PlanSnapshot<P> | null>;
    }
  >
>;

export function plans<Plan extends string>(
  catalog: Catalog<Plan>,
  checkout: ReturnType<typeof checkouts>,
  providers: RegisteredProviders<Plan>,
  now: () => Date,
  wallet?: Credits,
) {
  const { allowances } = catalog;
  let db: DBAdapter;
  let logger: InternalLogger;

  function bind(adapter: DBAdapter, log: InternalLogger) {
    if (db && db !== adapter) throw new Error("Create a billing instance per auth instance");
    db = adapter;
    logger = log;
  }

  /* Subscription verification and credit allocation */
  const known = (plan: unknown): plan is Plan =>
    typeof plan === "string" && plan !== "free" && Object.hasOwn(allowances, plan);
  const hasCredits = (plan: Plan) => known(plan) && allowances[plan]! > 0;

  function activeSubscription(provider: Provider, state: PlanSnapshot<Plan> | null, at: Date) {
    if (!state || !("plan" in state)) return null;
    if (
      providerFor(state.source) !== provider ||
      !state.subscriptionId ||
      !known(state.plan) ||
      (state.period?.paidPlan && !known(state.period.paidPlan)) ||
      !Number.isFinite(state.expiresAt.getTime())
    )
      throw new Error("Invalid subscription snapshot");
    return state.expiresAt > at ? state : null;
  }

  // Read only. The revision check below protects both lookups and the wallet in one commit.
  async function verifyHandoff(userId: string, provider: Provider) {
    try {
      const state = await providers[provider]!.read(userId);
      if (
        state &&
        ("blocked" in state ||
          "retry" in state ||
          "ignored" in state ||
          ("conflict" in state && state.conflict))
      )
        return { failure: "ambiguous" };
      return {
        active: activeSubscription(provider, state, now()),
        refund: state && "refund" in state ? state.refund : undefined,
      };
    } catch {
      return { failure: "verification_failed" };
    }
  }

  async function record(tx: Tx, userId: string, paid?: PaidPeriod<Plan>) {
    if (!paid?.paidPlan) return false;
    return !!(await payment(tx, userId, {
      reference: paid.reference ?? paid.id,
      periodId: paid.id,
      productId: paid.paidPlan,
      amount: allowances[paid.paidPlan]!,
      ifClaimed: paid.ifClaimed,
    }));
  }

  /* Only the verified owner can change access. A receipt may already exist
   * when the provider confirms the period or a conflicting subscription ends. */
  async function applyPeriod(tx: Tx, userId: string, active: Subscription<Plan>) {
    const at = now();
    const current = await currentPeriod(tx, userId, at);
    const paid = active.period;
    let periodId = paid?.id ?? active.subscriptionId;
    let startsAt = active.startsAt ?? at;
    // Stripe retains the cycle start after a change. Match the effective
    // grant by contract and dates, including when access is suspended.
    if (active.source === "web" && !paid?.change && startsAt <= at) {
      const cycle =
        current ??
        (
          await tx.findMany<StoredPeriod>({
            model: "billingPeriods",
            where: [
              ...accountKey(userId),
              { field: "subscriptionId", value: active.subscriptionId },
              { field: "startsAt", operator: "gte", value: startsAt },
              { field: "startsAt", operator: "lte", value: at },
            ],
            sortBy: { field: "startsAt", direction: "desc" },
            limit: 1,
          })
        )[0];
      if (cycle?.subscriptionId === active.subscriptionId && cycle.startsAt >= startsAt)
        periodId = cycle.periodId;
    }
    const replacement =
      current &&
      (current.subscriptionSource !== active.source ||
        (active.source === "web" && current.subscriptionId !== active.subscriptionId));
    const previous = await tx.findOne<StoredPeriod>({
      model: "billingPeriods",
      where: periodKey(userId, periodId),
    });
    if (previous) startsAt = previous.startsAt;
    if (replacement && startsAt < at) startsAt = at;
    const receipt = paid && (await periodReceipt(tx, userId, periodId));
    const enabled =
      !receipt?.refunded || (active.source === "web" && startsAt <= at && previous?.enabled !== false);
    if (
      !replacement &&
      previous &&
      current &&
      current.periodId !== periodId &&
      previous.endsAt <= current.startsAt &&
      startsAt <= current.startsAt
    )
      return false;
    if (startsAt >= active.expiresAt) throw new CreditError("CONFLICT");
    if (startsAt <= at) {
      // A confirmed switch retires old grants, even if they were suspended.
      await tx.updateMany({
        model: "billingPeriods",
        where: [
          ...accountKey(userId),
          active.source === "web"
            ? { field: "subscriptionId", operator: "ne", value: active.subscriptionId }
            : { field: "subscriptionSource", operator: "ne", value: active.source },
          { field: "endsAt", operator: "gt", value: at },
        ],
        update: { enabled: false, periodCredits: 0, quota: 0 },
      });
    }
    const result = await savePeriod(
      tx,
      {
        userId,
        periodId,
        startsAt,
        endsAt: active.expiresAt,
        subscriptionId: active.subscriptionId,
        subscriptionSource: active.source,
        plan: active.plan,
        quota: receipt?.quota ?? null,
        periodCredits: receipt?.periodCredits ?? 0,
      },
      previous,
      enabled,
    );
    if (wallet && startsAt <= at && enabled && receipt && !previous?.quota && receipt.quota > 0) {
      await tx.update({
        model: "billingAccounts",
        where: accountKey(userId),
        update: { openingCredits: 0, creditsConsumed: 0, requestCount: 0 },
      });
    }
    return result;
  }

  async function sync(
    userId: string,
    provider: Provider,
    read: (currentId: string | null, active: boolean) => Promise<PlanSnapshot<Plan> | null>,
    event?: { checking?: boolean; refund?: PlanRefund; expiredAt?: Date },
  ) {
    if (!db) throw new Error("Initialize Better Auth before syncing plans");
    const account = await ensureAccount(db, userId);

    // Read the provider outside the transaction. Reject a result overtaken by another sync.
    const live = await currentPeriod(db, userId, now());
    const state = await read(account.subscriptionId ?? null, !!live);
    if (state && "retry" in state) {
      if (state.invoice) await walletTransaction(db, (tx) => record(tx, userId, state.invoice));
      throw new CreditError("CONFLICT");
    }
    if (state && "ignored" in state) {
      if (event?.checking) throw new CreditError("CONFLICT");
      return { ignored: true, reason: state.reason ?? "unconfirmed_or_protected_access" };
    }
    if (event?.checking && !state && !account.subscriptionSource && !account.subscriptionConflict) return;

    const current = activeSubscription(provider, state, now());
    const inactive = state && "blocked" in state ? state : null;
    const invoice = state && "invoice" in state ? state.invoice : undefined;
    // A prior cycle still visible at the provider cannot revoke its paid successor.
    const expiredAt =
      event?.expiredAt ??
      inactive?.expiredAt ??
      (state && "expiresAt" in state ? state.expiresAt : undefined);
    if (!current && live && expiredAt && expiredAt <= live.startsAt && !event?.refund) {
      if (event?.checking && live.subscriptionSource) throw existingSubscription(live.subscriptionSource);
      return { ignored: true, reason: "older_period" };
    }
    const refundOnly = state && "refund" in state && live && live.periodId !== state.refund.reference;
    const decision = refundOnly
      ? {
          updateAccess: false,
          source: account.subscriptionSource,
          conflict: account.subscriptionConflict,
          verify: null,
        }
      : resolveSubscription(account, provider, current ?? inactive);
    const { verify, updateAccess } = decision;
    const target = verify ? providerFor(verify) : undefined;
    const handoff = target && (await verifyHandoff(userId, target));
    const active = handoff?.active ?? current;
    const source = handoff?.active?.source ?? decision.source;
    const conflict = handoff?.failure ? verify : decision.conflict;
    const adjustment =
      event?.refund ?? handoff?.refund ?? (state && "refund" in state ? state.refund : undefined);
    const owner = adjustment
      ? await receiptOwner(db, adjustment, adjustment.existingOnly ? undefined : userId)
      : null;

    const applied = await walletTransaction(db, async (tx) => {
      const changed = await tx.updateMany({
        model: "billingAccounts",
        where: [...accountKey(userId), { field: "planRevision", value: account.planRevision ?? null }],
        update: {
          ...(updateAccess && {
            subscriptionSource: source,
            subscriptionId: inactive ? account.subscriptionId : (active?.subscriptionId ?? null),
          }),
          subscriptionConflict: conflict,
          planRevision: crypto.randomUUID(),
        },
      });
      if (changed !== 1) throw new CreditError("CONFLICT");
      if (wallet) await lockFunds(tx, userId, wallet.config);
      if (adjustment && owner === userId) await refundPayment(tx, userId, adjustment, now());
      const recorded = await record(tx, userId, invoice);
      // A price-only adjustment on the same plan cannot refresh spent credits.
      if (
        active?.period?.change &&
        live?.subscriptionId === active.subscriptionId &&
        live.periodId !== active.period.id
      ) {
        const original = await periodReceipt(tx, userId, live.periodId);
        if (original && original.productId === active.period.paidPlan && !original.refunded) {
          const { id, reference, paidPlan } = active.period;
          return !!(await payment(tx, userId, {
            reference: reference ?? id,
            periodId: id,
            productId: paidPlan,
            amount: 0,
          }));
        }
      }
      const funded = await record(tx, userId, active?.period);
      if (!updateAccess) return recorded || funded;
      if (active) return (await applyPeriod(tx, userId, active)) || recorded || funded;
      if (adjustment) {
        if (owner !== userId && adjustment.refundAmount === adjustment.paymentAmount)
          await tx.updateMany({
            model: "billingPeriods",
            where: periodKey(userId, adjustment.reference),
            update: { enabled: false },
          });
        return true;
      }
      // A pause caps effective access until the provider extends it again.
      // Loss of ownership invalidates even grants that have not started.
      const ended = !inactive && !expiredAt;
      const at = now();
      return !!(await tx.updateMany({
        model: "billingPeriods",
        where: [
          ...accountKey(userId),
          { field: "subscriptionSource", value: account.subscriptionSource },
          { field: "endsAt", operator: "gt", value: at },
          ...(ended
            ? [{ field: "enabled", value: true }]
            : [{ field: "startsAt", operator: "lte" as const, value: at }]),
        ],
        update: ended ? { enabled: false } : { endsAt: at },
      }));
    });

    if (handoff?.failure) {
      logger.error("Subscription handoff failed", {
        event: "subscription_handoff_failed",
        userId,
        previous: account.subscriptionSource,
        conflicting: verify,
        reason: handoff.failure,
      });
    } else if (
      conflict &&
      (source !== account.subscriptionSource || conflict !== account.subscriptionConflict)
    ) {
      logger.warn("Overlapping subscriptions", {
        event: "subscription_conflict",
        userId,
        active: source,
        conflicting: conflict,
      });
    }
    // Never hold two wallets at once. A transferred payment still belongs to its original owner.
    if (adjustment && owner && owner !== userId) await wallet?.commands.refund(owner, adjustment);
    if (active) await checkout.onActivation(userId, active.source, active.conflict);
    if (inactive && event?.checking) throw existingSubscription(inactive.blocked);
    return {
      verified: target,
      reason: active?.period?.paidPlan || invoice ? "duplicate_payment" : "unchanged_access",
      ignored: !applied && !adjustment && account.subscriptionConflict === conflict,
    };
  }

  /* Subscription reads are local, including after a renewal boundary. */
  async function load(userId: string) {
    if (!db) throw new Error("Initialize Better Auth before reading subscriptions");
    const period = await currentPeriod(db, userId, now());
    return period?.plan
      ? {
          plan: period.plan,
          planExpiresAt: period.endsAt,
          subscriptionSource: period.subscriptionSource,
        }
      : null;
  }

  function project(account: StoredPlan | null) {
    if (account?.planExpiresAt && account.planExpiresAt > now() && known(account.plan)) {
      const { plan, planExpiresAt, subscriptionSource } = account;
      return { plan, planExpiresAt, subscriptionSource };
    }
    return { plan: "free" as const, planExpiresAt: null, subscriptionSource: null };
  }

  async function get(userId: string) {
    return project(await load(userId));
  }

  async function claims(user: { id: string }) {
    const { plan, planExpiresAt, subscriptionSource } = await get(user.id);
    return { plan, planExpiresAt: planExpiresAt?.toISOString() ?? null, subscriptionSource };
  }

  const getSubscription = createAuthEndpoint(
    "/billing/subscription",
    { method: "GET", metadata: { noStore: true }, use: [sensitiveSessionMiddleware] },
    async (ctx) => ctx.json(await get(ctx.context.session.user.id)),
  );
  // Filter before counting or paginating, using the same clock and catalog as the profile.
  const paidPlans = Object.keys(allowances);
  const view = {
    project,
    active: () => [{ field: "plan", operator: "in" as const, value: paidPlans }, ...activeAt(now())],
  };
  return { bind, sync, get, view, getSubscription, claims, hasCredits };
}
