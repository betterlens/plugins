import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { z } from "zod";

const path = "/waitlist/join";
const maxConcurrent = 4;
const body = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  locale: z.string().max(35).regex(/^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i).optional(),
});

const limit = z.int().positive();
const limits = z.strictObject({
  window: limit.default(60),
  max: limit.default(5),
  globalMax: limit.default(100),
});

export interface WaitlistOptions {
  rateLimit?: z.input<typeof limits>;
}

export function waitlist(options: WaitlistOptions = {}) {
  const { window, max, globalMax } = limits.parse(options.rateLimit ?? {});
  const expirations: number[] = [];
  let inFlight = 0;

  return {
    id: "betterlens-waitlist",
    schema: {
      waitlist: {
        fields: {
          email: { type: "string", required: true, unique: true },
          locale: { type: "string", required: false },
          createdAt: { type: "date", required: true, index: true },
        },
      },
    },
    rateLimit: [{ pathMatcher: (p) => p === path, window, max }],
    endpoints: {
      joinWaitlist: createAuthEndpoint(path, { method: "POST", body }, async (ctx) => {
        // Reserve capacity across IPs before the first await. Rejections never extend the window.
        const now = Date.now();
        while (expirations.length && expirations[0]! <= now) expirations.shift();
        const atLimit = expirations.length >= globalMax;
        if (atLimit || inFlight >= maxConcurrent) {
          const retryAfter = atLimit ? Math.ceil((expirations[0]! - now) / 1000) : 1;
          ctx.setHeader("X-Retry-After", String(retryAfter));
          throw new APIError("TOO_MANY_REQUESTS", { message: "Too many requests. Please try again later." });
        }
        expirations.push(now + window * 1000);

        const db = ctx.context.adapter;
        const { email, locale } = ctx.body;
        inFlight++;
        try {
          await db.create({ model: "waitlist", data: { email, locale, createdAt: new Date(now) } });
        } catch (error) {
          // A retry or concurrent join must preserve the first registration.
          const existing = await db.findOne({
            model: "waitlist",
            where: [{ field: "email", value: email }],
            select: ["id"],
          });
          if (!existing) throw error;
        } finally {
          inFlight--;
        }
        return ctx.json({ success: true });
      }),
    },
  } satisfies BetterAuthPlugin;
}
