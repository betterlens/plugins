import { timingSafeEqual } from "node:crypto";
import type { AuthContext, BetterAuthPlugin } from "better-auth";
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
  transport?: "websocket" | "http";
  /** Set to false to hide all billing views, including balances and licenses. */
  billing?: boolean;
  /** Set to false to hide waitlist emails and counts. */
  waitlist?: boolean;
  /**
   * Enables partial name search. Disabled by default. Searches can scan the entire user
   * table and slow the database. Configure an appropriate index before enabling this.
   * The connector neither checks indexes nor sets a SQL timeout.
   */
  experimentalNameSearch?: boolean;
}

export function connector({ apiKey, transport = "websocket", billing = true, waitlist = true, experimentalNameSearch }: ConnectorOptions) {
  if (typeof apiKey !== "string" || !/^[!-~]{32,256}$/.test(apiKey))
    throw new TypeError("Use a dedicated connector key of 32 to 256 printable characters");
  function capabilities(context: AuthContext) {
    const plugins = context.options.plugins ?? [];
    const plugin: (BetterAuthPlugin & { billingViews?: BillingViews }) | undefined = billing
      ? plugins.find((p) => p.id === "betterlens-billing")
      : undefined;
    const views = plugin?.billingViews;
    const features = {
      nameSearch: experimentalNameSearch === true,
      sessions: !!context.tables.session,
      organizations: plugins.some((p) => p.id === "organization"),
      waitlist: waitlist && plugins.some((p) => p.id === "betterlens-waitlist"),
      plans: !!views?.subscription,
      credits: !!views?.credits,
      licenses: !!views?.licenses,
    };
    return { features, views };
  }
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

  /*
   * Both transports use this closed list of read operations and the same validators.
   */
  async function dispatch(context: AuthContext, action: string, input: unknown) {
    const { features, views } = capabilities(context);
    const db = context.adapter;
    switch (action) {
      case "features": return { version: 1, ...features };
      case "overview": return read(() => overview(db, features.sessions));
      case "users": {
        const query = filters.parse(input);
        if ("name" in query && !features.nameSearch) throw new APIError("NOT_FOUND");
        return read(() => users(db, query, features.sessions));
      }
      case "sessions":
        if (features.sessions) return read(() => sessions(db, pagination.parse(input)));
        break;
      case "organizations":
        if (features.organizations) return read(() => organizations(db, pagination.parse(input)));
        break;
      case "waitlist":
        if (features.waitlist) return read(() => waitlistEntries(db, pagination.parse(input)));
        break;
      case "waitlist/overview":
        if (features.waitlist) return read(() => registrations(db, "waitlist"));
        break;
      case "billing":
        return readBilling(() => billingSnapshot(db, views, userFilter.parse(input).userId));
      case "billing/subscriptions":
        return readBilling(() => subscriptions(db, views, billingPage.parse(input)));
      case "billing/credits":
        return readBilling(() => balances(db, views, billingPage.parse(input)));
      case "billing/licenses":
        return readBilling(() => licenses(db, views, licensePage.parse(input)));
    }
    const user = /^users\/([^/]+)$/.exec(action);
    if (user) return read(() => detail(db, id(decodeURIComponent(user[1]!)), features.sessions));
    const org = /^organizations\/([^/]+)\/members$/.exec(action);
    if (org && features.organizations)
      return read(() => members(db, id(decodeURIComponent(org[1]!)), pagination.parse(input)));
    throw new APIError("NOT_FOUND");
  }

  const userFilter = z.strictObject({ userId: z.string().min(1).max(256).optional() });
  if (transport === "websocket") {
    return {
      id: "betterlens-connector",
      init(context: AuthContext) {
        void import("./socket.js").then(({ connect }) =>
          connect(apiKey, (action, params) => dispatch(context, action, params)),
        ).catch(() => console.warn("[BetterLens] Could not start connector."));
      },
    } satisfies BetterAuthPlugin;
  }

  /* HTTP is explicitly enabled for short-lived runtimes. */
  const expected = Buffer.from("Bearer " + apiKey);
  const authorize = createAuthMiddleware(async (ctx) => {
    ctx.setHeader("Cache-Control", "private, no-store");
    const actual = Buffer.from(ctx.headers?.get("authorization") ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new APIError("UNAUTHORIZED");
  });
  const get = {
    method: "GET" as const,
    use: [authorize],
    metadata: { scope: "http" as const, noStore: true },
  };
  const route = (action: string, query?: z.ZodType) =>
    createAuthEndpoint(`/betterlens/${action}`, { ...get, query }, async (ctx) =>
      ctx.json(await dispatch(ctx.context, action, ctx.query ?? {})),
    );
  return {
    id: "betterlens-connector",
    endpoints: {
      lensFeatures: route("features"),
      lensOverview: route("overview"),
      lensUsers: route("users", filters),
      lensUser: createAuthEndpoint("/betterlens/users/:id", get, async (ctx) =>
        ctx.json(await dispatch(ctx.context, "users/" + encodeURIComponent(id(ctx.params.id)), {})),
      ),
      lensSessions: route("sessions", pagination),
      lensOrganizations: route("organizations", pagination),
      lensMembers: createAuthEndpoint("/betterlens/organizations/:id/members", { ...get, query: pagination }, async (ctx) =>
        ctx.json(await dispatch(ctx.context, "organizations/" + encodeURIComponent(id(ctx.params.id)) + "/members", ctx.query)),
      ),
      lensWaitlist: route("waitlist", pagination),
      lensWaitlistOverview: route("waitlist/overview"),
      lensBilling: route("billing", userFilter),
      lensSubscriptions: route("billing/subscriptions", billingPage),
      lensCredits: route("billing/credits", billingPage),
      lensLicenses: route("billing/licenses", licensePage),
    },
  } satisfies BetterAuthPlugin;
}
