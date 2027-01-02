import type { Services } from "../../plugin.js";
import type { PlanSnapshot } from "../../subscriptions/index.js";
import { subscriber, type Purchase, type RevenueCatConfig } from "./subscription.js";
import { webhook } from "./webhook.js";

export function revenuecat<P extends string>(config: RevenueCatConfig, services: Services<P>) {
  if (!config.apiKey || !["SANDBOX", "PRODUCTION"].includes(config.environment))
    throw new Error("Invalid RevenueCat settings");
  const options = { ...config, ...services };
  const lookup =
    (userId: string, purchase?: Purchase<P>, testEvent = false) =>
    async (currentId: string | null, active: boolean) => {
      const protectLive = active && !!currentId?.startsWith("rc:PRODUCTION:");
      if (testEvent && protectLive) return { ignored: true } as const;
      return subscriber(
        options,
        (options.userPrefix ?? "") + userId,
        purchase,
        protectLive,
        testEvent,
        currentId,
      );
    };
  const read = (userId: string): Promise<PlanSnapshot<P> | null> => lookup(userId)(null, false);
  const refresh = async (userId: string, checking = false) =>
    (await services.subscriptions!.sync(userId, "revenuecat", lookup(userId), { checking }))?.verified;
  return { read, refresh, endpoints: { revenueCatWebhook: webhook(options, lookup) } };
}
