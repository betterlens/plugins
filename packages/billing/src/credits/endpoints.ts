import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { z } from "zod";
import { CreditError, operationId } from "./schema.js";
import type { CreditBalance, CreditReceipt } from "./index.js";
import { checkToken, requireToken } from "../token.js";

interface Commands {
  packStats(userId: string, range: { days: number }): Promise<{ packs: number; credits: number }>;
  balance(userId: string): Promise<CreditBalance>;
  reserve(userId: string, id: string, units: number, requestId?: string): Promise<CreditReceipt>;
  consume(userId: string, id: string, units: number, requestId?: string): Promise<CreditReceipt>;
  settle(userId: string, id: string, actual: number): Promise<CreditReceipt>;
  release(userId: string, id: string): Promise<CreditReceipt>;
}

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => v.trim() === v && !v.includes("\0"));
const operation = z.strictObject({ userId: id, operationId });
const debit = operation.extend({ amount: z.int().positive() });

function requestId(headers?: Headers) {
  const value = headers?.get("X-BetterLens-Request-Id");
  if (value == null) return;
  if (!id.safeParse(value).success) throw new APIError("BAD_REQUEST");
  return value;
}

async function run<T>(call: () => Promise<T>) {
  try {
    return await call();
  } catch (e) {
    if (!(e instanceof CreditError)) throw e;
    throw new APIError(e.code.startsWith("UNKNOWN") ? "NOT_FOUND" : "CONFLICT", {
      code: e.code,
      message: e.message,
    });
  }
}

export function endpoints(commands: Commands, token?: string) {
  if (token !== undefined) checkToken(token);
  const post = <P extends string, T extends z.ZodObject, R extends object>(
    path: P,
    body: T,
    call: (input: z.output<T>, headers?: Headers) => Promise<R>,
  ) =>
    createAuthEndpoint(path, { method: "POST", body }, async (ctx) => {
      requireToken(ctx.headers, token);
      return ctx.json(await run(() => call(ctx.body as z.output<T>, ctx.headers)));
    });
  return {
    getCreditBalance: createAuthEndpoint(
      "/credits/balance",
      { method: "GET", metadata: { noStore: true }, use: [sensitiveSessionMiddleware] },
      async (ctx) => ctx.json(await run(() => commands.balance(ctx.context.session.user.id))),
    ),
    packStats: post("/credits/pack-stats", z.strictObject({ userId: id, days: z.int().positive() }), (b) =>
      commands.packStats(b.userId, { days: b.days }),
    ),
    reserveCredits: post("/credits/reserve", debit, (b, headers) =>
      commands.reserve(b.userId, b.operationId, b.amount, requestId(headers)),
    ),
    consumeCredits: post("/credits/consume", debit, (b, headers) =>
      commands.consume(b.userId, b.operationId, b.amount, requestId(headers)),
    ),
    settleCredits: post("/credits/settle", operation.extend({ actual: z.int().nonnegative() }), (b) =>
      commands.settle(b.userId, b.operationId, b.actual),
    ),
    releaseCredits: post("/credits/release", operation, (b) => commands.release(b.userId, b.operationId)),
  };
}
