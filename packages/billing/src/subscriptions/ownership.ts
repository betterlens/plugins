import type { Provider } from "../catalog.js";

export type Platform = "web" | "ios" | "android";

export interface Ownership {
  subscriptionSource: Platform | null;
  subscriptionId: string | null;
  planExpiresAt: Date | null;
  subscriptionConflict: Platform | null;
}

export function providerFor(platform: Platform): Provider {
  return platform === "web" ? "stripe" : "revenuecat";
}

// Each provider reports all its current purchases. Only the owner can confirm its subscription ended.
export function resolveSubscription(
  current: Ownership,
  provider: Provider,
  state: { source: Platform; conflict?: Platform } | { blocked: Platform; conflict?: Platform } | null,
) {
  const owner = current.subscriptionSource ?? null;
  const owns = owner !== null && providerFor(owner) === provider;
  const previous = current.subscriptionConflict;
  const other = previous && providerFor(previous) !== provider ? previous : null;

  // An unresolved handoff needs a conclusive answer from the flagged provider.
  if (!owner && previous && (other || state?.conflict || (state && "blocked" in state)))
    return { updateAccess: false, source: null, conflict: previous };

  // Only a confirmed end with a cross-provider conflict needs another lookup.
  if (!state && owns) return { updateAccess: true, source: null, conflict: null, verify: other };
  if (!state) return { updateAccess: false, source: owner, conflict: other };

  // No paid access, but an existing subscription still prevents a second checkout.
  if ("blocked" in state) return { updateAccess: owns, source: owner, conflict: state.conflict ?? other };

  // An overlapping provider or second mobile store cannot take over.
  if (owner && (!owns || (state.conflict && owner !== state.source)))
    return { updateAccess: false, source: owner, conflict: state.source };

  // First activation or an update from the current provider.
  return { updateAccess: true, source: state.source, conflict: state.conflict ?? other };
}
