import type { Services } from "../../plugin.js";
import { subscriber, type Purchase, type RevenueCatConfig } from "./subscription.js";
import { webhook } from "./webhook.js";

export function revenuecat<P extends string>(config: RevenueCatConfig, services: Services<P>) {
  if (!config.apiKey || !["SANDBOX", "PRODUCTION"].includes(config.environment))
    throw new Error("Invalid RevenueCat settings");
  const options = { ...config, ...services };
  const read = (userId: string, purchase?: Purchase) =>
    subscriber(options, (options.userPrefix ?? "") + userId, purchase);
  const refresh = (userId: string, checking = false) =>
    services.subscriptions!.sync(userId, "revenuecat", () => read(userId), { checking });
  return { read, refresh, endpoints: { revenueCatWebhook: webhook(options, read) } };
}
