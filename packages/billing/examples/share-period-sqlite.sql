-- Billing 0.4.0 with the default Better Auth schema. Run once before the Better Auth migration.
-- SQLite requires a table rebuild to remove an inline UNIQUE constraint.
BEGIN IMMEDIATE;
CREATE TABLE "billingCreditPayments_new" (
  "id" text NOT NULL PRIMARY KEY,
  "userId" text REFERENCES "user" ("id") ON DELETE SET NULL,
  "reference" text NOT NULL UNIQUE,
  "periodId" text,
  "amount" bigint NOT NULL,
  "packId" text,
  "quantity" integer,
  "purchasedAt" date,
  "pending" integer NOT NULL,
  "refundAmount" bigint NOT NULL,
  "paymentAmount" bigint NOT NULL,
  "adjustedAt" bigint NOT NULL
);
INSERT INTO "billingCreditPayments_new"
  SELECT "id", "userId", "reference", "periodId", "amount", "packId", "quantity",
         "purchasedAt", "pending", "refundAmount", "paymentAmount", "adjustedAt"
  FROM "billingCreditPayments";
DROP TABLE "billingCreditPayments";
ALTER TABLE "billingCreditPayments_new" RENAME TO "billingCreditPayments";
CREATE INDEX "billingCreditPayments_userId_purchasedAt_idx" ON "billingCreditPayments" ("userId", "purchasedAt");
COMMIT;
