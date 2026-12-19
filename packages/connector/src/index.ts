import { timingSafeEqual } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { z } from "zod";
import {
  balances,
  billingPage,
  billingSnapshot,
  licensePage,
  licenses,
  subscriptions,
  type BillingViews,
} from "./billing.js";
import { members, organizations, sessions } from "./activity.js";
import { detail, filters, overview, pagination, registrations, users, waitlistEntries } from "./queries.js";

export interface ConnectorOptions {
  apiKey: string;
  billing?: boolean;
  waitlist?: boolean;
  /**
   * Enables partial name search. Disabled by default. Searches can scan the entire user
   * table and slow the database. Configure an appropriate index before enabling this.
   * The connector neither checks indexes nor sets a SQL timeout.
   */
  experimentalNameSearch?: boolean;
}

export function connector({ apiKey, billing = false, waitlist, experimentalNameSearch }: ConnectorOptions) {
  if (typeof apiKey !== "string" || !/^[!-~]{32,256}$/.test(apiKey))
    throw new TypeError("Use a dedicated connector key of 32 to 256 printable characters");
  const expected = Buffer.from("Bearer " + apiKey);
  const authorize = createAuthMiddleware(async (ctx) => {
    ctx.setHeader("Cache-Control", "private, no-store");
    const actual = Buffer.from(ctx.headers?.get("authorization") ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new APIError("UNAUTHORIZED");
    const plugins = ctx.context.options.plugins ?? [];
    const plugin: (BetterAuthPlugin & { billingViews?: BillingViews }) | undefined = billing
      ? plugins.find((p) => p.id === "betterlens-billing")
      : undefined;
    const views = plugin?.billingViews;
    const features = {
      nameSearch: experimentalNameSearch === true,
      sessions: !!ctx.context.tables.session,
      organizations: plugins.some((p) => p.id === "organization"),
      waitlist: waitlist === true && plugins.some((p) => p.id === "betterlens-waitlist"),
      plans: !!views?.subscription,
      credits: !!views?.credits,
      licenses: !!views?.licenses,
    };
    return { features, views };
  });
  const get = {
    method: "GET" as const,
    use: [authorize],
    metadata: { scope: "http" as const, noStore: true },
  };
  const directory = { ...get, query: billingPage };
  function id(value: string) {
    if (!value || value.length > 256) throw new APIError("BAD_REQUEST");
    return value;
  }

  // A project key can be used outside the dashboard. Share a small rate budget
  // across billing reads, after authentication and before the first database call.
  const billingReads: number[] = [];
  function readBilling<T>(run: () => Promise<T>) {
    const now = Date.now();
    while (billingReads.length && billingReads[0]! <= now) billingReads.shift();
    if (billingReads.length >= 15) throw new APIError("TOO_MANY_REQUESTS");
    billingReads.push(now + 1000);
    return read(run);
  }

  // Bound concurrent dashboard reads per plugin instance, without queueing work.
  let inFlight = 0;
  async function read<T>(run: () => Promise<T>) {
    if (inFlight >= 4) throw new APIError("TOO_MANY_REQUESTS");
    inFlight++;
    try {
      return await run();
    } finally {
      inFlight--;
    }
  }

  /* Every endpoint shares the same project key. No session or database hooks. */
  return {
    id: "betterlens-connector",
    endpoints: {
      lensFeatures: createAuthEndpoint("/betterlens/features", get, async (ctx) =>
        ctx.json({ version: 1, ...ctx.context.features }),
      ),
      lensOverview: createAuthEndpoint("/betterlens/overview", get, async (ctx) =>
        ctx.json(await read(() => overview(ctx.context.adapter, ctx.context.features.sessions))),
      ),
      lensUsers: createAuthEndpoint("/betterlens/users", { ...get, query: filters }, async (ctx) => {
        if ("name" in ctx.query && !ctx.context.features.nameSearch) throw new APIError("NOT_FOUND");
        return ctx.json(
          await read(() => users(ctx.context.adapter, ctx.query, ctx.context.features.sessions)),
        );
      }),
      lensUser: createAuthEndpoint("/betterlens/users/:id", get, async (ctx) =>
        ctx.json(
          await read(() => detail(ctx.context.adapter, id(ctx.params.id), ctx.context.features.sessions)),
        ),
      ),
      lensSessions: createAuthEndpoint("/betterlens/sessions", { ...get, query: pagination }, async (ctx) => {
        if (!ctx.context.features.sessions) throw new APIError("NOT_FOUND");
        return ctx.json(await read(() => sessions(ctx.context.adapter, ctx.query)));
      }),
      lensOrganizations: createAuthEndpoint(
        "/betterlens/organizations",
        { ...get, query: pagination },
        async (ctx) => {
          if (!ctx.context.features.organizations) throw new APIError("NOT_FOUND");
          return ctx.json(await read(() => organizations(ctx.context.adapter, ctx.query)));
        },
      ),
      lensMembers: createAuthEndpoint(
        "/betterlens/organizations/:id/members",
        { ...get, query: pagination },
        async (ctx) => {
          if (!ctx.context.features.organizations) throw new APIError("NOT_FOUND");
          return ctx.json(await read(() => members(ctx.context.adapter, id(ctx.params.id), ctx.query)));
        },
      ),
      lensWaitlist: createAuthEndpoint("/betterlens/waitlist", { ...get, query: pagination }, async (ctx) => {
        if (!ctx.context.features.waitlist) throw new APIError("NOT_FOUND");
        return ctx.json(await read(() => waitlistEntries(ctx.context.adapter, ctx.query)));
      }),
      lensWaitlistOverview: createAuthEndpoint("/betterlens/waitlist/overview", get, async (ctx) => {
        if (!ctx.context.features.waitlist) throw new APIError("NOT_FOUND");
        return ctx.json(await read(() => registrations(ctx.context.adapter, "waitlist")));
      }),
      lensBilling: createAuthEndpoint(
        "/betterlens/billing",
        { ...get, query: z.strictObject({ userId: z.string().min(1).max(256).optional() }) },
        async (ctx) =>
          ctx.json(
            await readBilling(() =>
              billingSnapshot(ctx.context.adapter, ctx.context.views, ctx.query.userId),
            ),
          ),
      ),
      lensSubscriptions: createAuthEndpoint("/betterlens/billing/subscriptions", directory, async (ctx) =>
        ctx.json(await readBilling(() => subscriptions(ctx.context.adapter, ctx.context.views, ctx.query))),
      ),
      lensCredits: createAuthEndpoint("/betterlens/billing/credits", directory, async (ctx) =>
        ctx.json(await readBilling(() => balances(ctx.context.adapter, ctx.context.views, ctx.query))),
      ),
      lensLicenses: createAuthEndpoint(
        "/betterlens/billing/licenses",
        { ...get, query: licensePage },
        async (ctx) =>
          ctx.json(await readBilling(() => licenses(ctx.context.adapter, ctx.context.views, ctx.query))),
      ),
    },
  } satisfies BetterAuthPlugin;
}
