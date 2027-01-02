import type { DBAdapter, DBTransactionAdapter as Tx, InternalLogger } from "better-auth";
import { createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import type { Catalog, Provider } from "../catalog.js";
import { existingSubscription, type checkouts, type BillingProvider } from "../payments/checkout.js";
import { providerFor, resolveSubscription, type Platform } from "./ownership.js";
import { accountKey, ensureAccount, type BillingAccount } from "../accounts.js";
import { CreditError } from "../credits/schema.js";
import { activatePeriod, payment, receiptOwner, type Refund } from "../credits/payments.js";
import { walletTransaction, withWallet } from "../credits/balance.js";
import type { Credits } from "../credits/index.js";

export interface PaidPeriod<P extends string> {
  id: string;
  reference?: string;
  paidPlan?: P;
  ifClaimed?: "access-only";
  upgrade?: boolean;
}

type PlanRefund = Refund & { existingOnly?: boolean };
type StoredPlan = Pick<BillingAccount, "plan" | "planExpiresAt" | "subscriptionSource">;

interface Subscription<P extends string> {
  source: Platform;
  subscriptionId: string;
  conflict?: Platform;
  pending?: string;
  plan: P;
  expiresAt: Date;
  period?: PaidPeriod<P>;
  refund?: PlanRefund;
  cycleEnd?: number;
}

export type PlanSnapshot<P extends string> =
  | Subscription<P>
  | { blocked: Platform; conflict?: Platform; invoice?: PaidPeriod<P>; cycleEnd?: number }
  | { refund: PlanRefund }
  | { ignored: true; refund?: PlanRefund }
  | { retry: true; pending?: string; invoice?: PaidPeriod<P> };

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

  // Receipts prove payment. Only an access update can change the current allowance.
  async function syncCredits(
    tx: Tx,
    userId: string,
    changes: {
      updateAccess?: boolean;
      endPeriod?: boolean;
      active?: Subscription<Plan> | null;
      pending?: string;
      invoice?: PaidPeriod<Plan>;
      adjustment?: Refund;
    },
  ) {
    const { updateAccess, active, pending, invoice, adjustment } = changes;
    if (!wallet || (!updateAccess && !pending && !invoice && !active?.period?.paidPlan && !adjustment))
      return;
    return withWallet(tx, userId, wallet.config, async (w) => {
      let applied = adjustment ? await payment(tx, w, adjustment) : false;
      if (pending)
        applied =
          (await payment(tx, w, {
            reference: pending,
            periodId: pending,
            amount: null,
            ifClaimed: "access-only",
          })) || applied;
      // A late invoice and the verified replacement can describe different payments.
      for (const paid of [invoice, active?.period]) {
        if (!paid?.paidPlan || !hasCredits(paid.paidPlan)) continue;
        if (paid.upgrade && (!updateAccess || paid.id !== w.periodId)) throw new CreditError("CONFLICT");
        if (!paid.upgrade && paid.id === w.periodId) continue;
        applied =
          (await payment(tx, w, {
            reference: paid.reference ?? paid.id,
            periodId: paid.id,
            amount: allowances[paid.paidPlan]!,
            ifClaimed: paid.ifClaimed,
            upgrade: paid.upgrade,
          })) || applied;
      }
      if (!updateAccess) return applied;
      if (changes.endPeriod) {
        w.periodId = null;
        w.periodCredits = 0;
      }
      const period = active?.period && {
        id: active.period.id,
        reference: active.period.reference,
        expiresAt: active.expiresAt,
        planUnits: allowances[active.plan],
        // Mobile stores issue a new transaction for a change within the same paid cycle.
        upgrade:
          active.period.upgrade ||
          (active.source !== "web" &&
            !!w.periodId &&
            active.period.id !== w.periodId &&
            w.periodExpiresAt?.getTime() === +active.expiresAt),
      };
      return (await activatePeriod(tx, w, period)) || applied;
    });
  }

  async function sync(
    userId: string,
    provider: Provider,
    read: (currentId: string | null, active: boolean) => Promise<PlanSnapshot<Plan> | null>,
    event?: { checking?: boolean; refund?: PlanRefund },
  ) {
    if (!db) throw new Error("Initialize Better Auth before syncing plans");
    const account = await ensureAccount(db, userId);

    // Read the provider outside the transaction. Reject a result overtaken by another sync.
    const state = await read(
      account.subscriptionId ?? null,
      !!account.planExpiresAt && account.planExpiresAt > now(),
    );
    if (state && "retry" in state) {
      // Keep authenticated evidence when a lookup fails to confirm the transaction.
      if (wallet && (state.pending || state.invoice))
        await walletTransaction(db, (tx) => syncCredits(tx, userId, state));
      throw new CreditError("CONFLICT");
    }

    // An earlier cycle can still be visible just after a confirmed early renewal.
    const older =
      state &&
      "cycleEnd" in state &&
      state.cycleEnd &&
      account.planExpiresAt &&
      account.subscriptionSource === ("blocked" in state ? state.blocked : state.source) &&
      state.cycleEnd < +account.planExpiresAt &&
      event?.refund?.reference !== account.subscriptionId;
    if (state && ("ignored" in state || older)) {
      const refund = event?.refund ?? ("refund" in state ? state.refund : undefined);
      if (refund) await wallet?.refundReceipt(userId, refund);
      if (event?.checking) throw new CreditError("CONFLICT");
      return { ignored: !refund };
    }
    if (event?.checking && !state && !account.subscriptionSource && !account.subscriptionConflict) return;

    const current = activeSubscription(provider, state, now());
    const inactive = state && "blocked" in state ? state : null;
    const decision = resolveSubscription(account, provider, current ?? inactive);
    const { updateAccess, verify } = decision;
    const target = verify ? providerFor(verify) : undefined;
    const handoff = target && (await verifyHandoff(userId, target));
    const active = handoff?.active ?? current;
    const source = handoff?.active?.source ?? decision.source;
    const conflict = handoff?.failure ? verify : decision.conflict;
    const adjustment =
      event?.refund ?? handoff?.refund ?? (state && "refund" in state ? state.refund : undefined);
    const owner =
      adjustment && wallet
        ? await receiptOwner(db, adjustment, adjustment.existingOnly ? undefined : userId)
        : null;

    const applied = await walletTransaction(db, async (tx) => {
      const changed = await tx.updateMany({
        model: "billingAccounts",
        where: [...accountKey(userId), { field: "planRevision", value: account.planRevision ?? null }],
        update: {
          ...(updateAccess && {
            plan: active?.plan ?? "free",
            planExpiresAt: active?.expiresAt ?? null,
            subscriptionSource: source,
            subscriptionId: inactive ? account.subscriptionId : (active?.subscriptionId ?? null),
          }),
          subscriptionConflict: conflict,
          planRevision: crypto.randomUUID(),
        },
      });
      if (changed !== 1) throw new CreditError("CONFLICT");
      return syncCredits(tx, userId, {
        updateAccess,
        endPeriod:
          !!verify || (!!account.subscriptionSource && !!source && account.subscriptionSource !== source),
        active,
        pending: active?.pending,
        invoice: inactive?.invoice,
        adjustment: owner === userId ? adjustment : undefined,
      });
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
    if (adjustment && owner && owner !== userId) await wallet!.commands.refund(owner, adjustment);
    if (active) await checkout.onActivation(userId, active.source, active.conflict);
    if (inactive && event?.checking) throw existingSubscription(inactive.blocked);
    const unchanged =
      account.plan === (active?.plan ?? "free") &&
      account.planExpiresAt?.getTime() === active?.expiresAt.getTime() &&
      account.subscriptionId === (active?.subscriptionId ?? null) &&
      account.subscriptionConflict === conflict;
    return { verified: target, ignored: !applied && unchanged && !adjustment };
  }

  /* Subscription reads are local. Only billing operations can contact a provider. */
  function load(userId: string) {
    if (!db) throw new Error("Initialize Better Auth before reading subscriptions");
    return db.findOne<StoredPlan>({
      model: "billingAccounts",
      where: accountKey(userId),
      select: ["plan", "planExpiresAt", "subscriptionSource"],
    });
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

  if (wallet) {
    wallet.config.refreshExpired = async (userId) => {
      const account = await load(userId);
      if (!account?.subscriptionSource || !account.planExpiresAt || account.planExpiresAt > now()) return;
      try {
        await providers[providerFor(account.subscriptionSource)]?.refresh(userId);
      } catch {
        // Expired credits remain unavailable. Permanent credits can still be spent.
      }
    };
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
    active: () => [
      { field: "plan", operator: "in" as const, value: paidPlans },
      { field: "planExpiresAt", operator: "gt" as const, value: now() },
    ],
  };
  return { bind, sync, get, view, getSubscription, claims, hasCredits };
}
