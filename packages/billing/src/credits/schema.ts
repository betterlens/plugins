import type { BetterAuthPlugin } from "better-auth";
import { z } from "zod";

export const operationId = z.uuidv7().toLowerCase();

export class CreditError extends Error {
  constructor(
    public readonly code:
      | "INSUFFICIENT_CREDITS"
      | "CONFLICT"
      | "UNKNOWN_USER"
      | "UNKNOWN_RESERVATION"
      | "EXPIRED"
      | "OPERATION_EXPIRED"
      | "OPERATION_IN_FUTURE",
  ) {
    super(code);
  }
}

export function identifier(id: string) {
  if (typeof id !== "string" || !id || id.length > 256 || id.trim() !== id || id.includes("\0"))
    throw new TypeError("Invalid identifier");
  return id;
}

export function signedAmount(value: number) {
  if (!Number.isSafeInteger(value)) throw new RangeError("Invalid credit amount");
  return value;
}

export function amount(value: number, allowZero = false) {
  if (signedAmount(value) < (allowZero ? 0 : 1)) throw new RangeError("Invalid credit amount");
  return value;
}

const owner = {
  type: "string",
  required: true,
  references: { model: "user", field: "id", onDelete: "cascade" },
} as const;

// pg returns int8 as strings. Convert only if the integer is exact.
const balanceUnits = {
  type: "number",
  bigint: true,
  required: true,
  transform: { output: (v: unknown) => (v === undefined ? undefined : signedAmount(Number(v))) },
} as const;

const units = {
  ...balanceUnits,
  transform: { output: (v: unknown) => (v === undefined ? undefined : amount(Number(v), true)) },
} as const;

// No user foreign key. A claimed allowance survives account deletion.
export const welcomeSchema = {
  billingWelcomeCredits: {
    fields: { identityHash: { type: "string", required: true, unique: true } },
  },
} as const;

export const accountOwner = { ...owner, unique: true } as const;
const counter = { ...units, defaultValue: 0 } as const;
const counters = { creditsConsumed: counter, requestCount: counter };
export const creditFields = {
  permanentCredits: { ...balanceUnits, defaultValue: 0 },
  openingCredits: {
    ...balanceUnits,
    required: false,
    transform: { output: (v: unknown) => (v == null ? null : signedAmount(Number(v))) },
  },
  reservedCredits: counter,
  ...counters,
  touchedAt: { type: "date", required: false },
} as const;

export const usageSchema = {
  billingUsage: {
    fields: {
      userId: owner,
      operationId: { type: "string", required: true },
      requestId: { type: "string", required: false },
      periodId: { type: "string", required: false },
      periodReserved: units,
      permanentReserved: units,
      status: { type: "string", required: true },
      consumed: units,
      expiresAt: { type: "date", required: true },
      createdAt: { type: "date", required: true },
    },
    indexes: [
      { fields: ["userId", "operationId"], unique: true },
      { fields: ["userId", "status", "expiresAt"] },
      { fields: ["userId", "requestId"] },
    ],
  },
} satisfies BetterAuthPlugin["schema"];

export const periodSchema = {
  billingPeriods: {
    fields: {
      userId: owner,
      periodId: { type: "string", required: true },
      subscriptionSource: { type: "string", required: false },
      subscriptionId: { type: "string", required: false },
      plan: { type: "string", required: false },
      startsAt: { type: "date", required: true },
      endsAt: { type: "date", required: true },
      enabled: { type: "boolean", required: true },
      quota: {
        ...units,
        required: false,
        transform: { output: (v: unknown) => (v == null ? null : amount(Number(v), true)) },
      },
      periodCredits: { ...balanceUnits, defaultValue: 0 },
      ...counters,
    },
    indexes: [
      { fields: ["userId", "periodId"], unique: true },
      { fields: ["userId", "endsAt"] },
      { fields: ["plan", "endsAt"] },
    ],
  },
  billingPayments: {
    fields: {
      // Retain the payment key after deletion so a replay cannot credit a different account.
      userId: {
        type: "string",
        required: false,
        references: { model: "user", field: "id", onDelete: "set null" },
      },
      reference: { type: "string", required: true, unique: true },
      periodId: { type: "string", required: false },
      amount: units,
      productId: { type: "string", required: false },
      quantity: { type: "number", required: false },
      purchasedAt: { type: "date", required: false },
      refundAmount: units,
      paymentAmount: units,
      adjustedAt: units,
    },
    indexes: [{ fields: ["userId", "purchasedAt"] }, { fields: ["userId", "periodId"] }],
  },
} satisfies BetterAuthPlugin["schema"];

export interface Wallet {
  userId: string;
  periodCredits: number;
  permanentCredits: number;
  reservedCredits: number;
  creditsConsumed: number;
  requestCount: number;
  periodId: string | null;
  periodExpiresAt: Date | null;
}

export interface Reservation {
  userId: string;
  operationId: string;
  requestId: string | null;
  periodId: string | null;
  periodReserved: number;
  permanentReserved: number;
  status: "pending" | "settled" | "released" | "expired";
  consumed: number;
  expiresAt: Date;
  createdAt: Date;
}
