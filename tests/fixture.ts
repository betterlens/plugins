/* Local integration fixture for dashboard tests. Uses synthetic accounts only. */
import { generateKeyPairSync } from "node:crypto";
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins";
import { connector } from "../packages/connector/src/index.js";
import { billing } from "../packages/billing/src/index.js";

const key = "PRIVATE-local-only-test-connector-key";
const days = (count: number) => new Date(Date.now() + count * 86400000);
async function fixture(teams: boolean) {
  const wallet = billing({
    catalog: {
      subscriptions: { pro: { credits: 100, stripe: { product: "prod_month", price: "month" } } },
      licenses: { desktop: { stripe: { product: "prod_year", price: "year" } } },
    },
    licenses: {
      product: "desktop",
      privateKey: generateKeyPairSync("ed25519")
        .privateKey.export({ format: "pem", type: "pkcs8" })
        .toString(),
    },
    providers: {
      stripe: {
        client: {
          customers: {},
          checkout: {},
          subscriptions: {},
          webhooks: {
            constructEventAsync() {
              throw new Error("No provider calls");
            },
          },
        },
        webhookSecret: "local",
        live: false,
        returnUrl: "https://example.org",
      },
    },
  });
  const options = {
    database: new Database(":memory:"),
    secret: "testing-only-betterlens-example-server-000",
    baseURL: "http://localhost:3000",
    telemetry: { enabled: false },
    rateLimit: { enabled: false },
    plugins: [
      connector({transport: "http", apiKey: key, billing: teams, experimentalNameSearch: teams }),
      ...(teams ? [organization(), wallet] : []),
    ],
  };
  await (await getMigrations(options)).runMigrations();
  const auth = betterAuth(options);
  const { adapter } = await auth.$context;
  async function add(model: string, id: string, data: Record<string, unknown>) {
    await adapter.create({
      model,
      forceAllowId: true,
      data: { id, createdAt: days(0), updatedAt: days(0), ...data },
    });
  }
  await add("user", "one", { name: "Adrian", email: "test@example.org", emailVerified: true });
  await add("user", "two", {
    name: "Ben",
    email: "ben@example.org",
    emailVerified: false,
    createdAt: days(-10),
  });
  await add("user", "three", {
    name: "Chris_100%",
    email: "chris@example.org",
    emailVerified: true,
    createdAt: days(-40),
  });
  for (const [id, userId, providerId] of [
    ["a", "one", "google"],
    ["b", "one", "apple"],
    ["c", "two", "google"],
  ]) {
    await add("account", id!, {
      accountId: id,
      userId,
      providerId,
      password: "PRIVATE",
      accessToken: "PRIVATE",
    });
  }
  for (const d of [1, -1])
    await add("session", "session" + d, { userId: "one", token: "PRIVATE" + d, expiresAt: days(d) });
  if (teams) {
    await add("organization", "org", { name: "Acorn", slug: "acorn" });
    await add("organization", "empty", { name: "Other", slug: "other" });
    await add("member", "m1", { organizationId: "org", userId: "one", role: "owner", createdAt: days(-1) });
    await add("member", "m2", { organizationId: "org", userId: "two", role: "admin" });
    await add("billingAccounts", "pro-account", {
      userId: "one",
      plan: "pro",
      subscriptionSource: "web",
      planExpiresAt: days(25),
      subscriptionConflict: "ios",
      stripeCustomerId: "PRIVATE",
    });
    await add("billingAccounts", "checkout-only", { userId: "two", stripeCustomerId: "PRIVATE-two" });
    await add("billingAccounts", "expired", {
      userId: "three",
      plan: "pro",
      subscriptionSource: "web",
      planExpiresAt: days(-1),
    });
    await add("billingLicenses", "desktop", {
      userId: "one",
      subscriptionId: "PRIVATE",
      license: "desktop",
      expiresAt: days(350),
      status: "active",
      revision: "PRIVATE",
      codeHash: "PRIVATE",
      encryptedCode: "PRIVATE",
      cancelAtPeriodEnd: false,
    });
    await wallet.credits.renew("one", { id: "period", amount: 100, expiresAt: days(25) });
    await wallet.credits.purchase("one", "pack", 50);
    await wallet.credits.reserve("one", Bun.randomUUIDv7(), 3);
  }
  return auth;
}
const auth = await fixture(process.argv.includes("--teams"));
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => auth.handler(req) });
console.log(server.port);
