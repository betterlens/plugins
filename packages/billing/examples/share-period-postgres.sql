-- Billing 0.4.0 with the default Better Auth schema. Run once before the Better Auth migration.
ALTER TABLE "billingCreditPayments" DROP CONSTRAINT "billingCreditPayments_periodId_key";
