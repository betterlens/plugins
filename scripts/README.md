# Upgrading an existing Billing database

New databases only need Better Auth migrations. For 0.3 and 0.4, use the [one-time converter](convert-billing.ts) in a maintenance window. It runs outside the plugin. Never start the new readers on unconverted data.

1. Pause writes, retain incoming deliveries for retry and take a restorable backup. Work on a copy. Keep the old adapter and schema connected to the frozen source. Use a second adapter for the copy, with Billing 0.5 and the same catalog and features. Enable SQLite foreign keys on each connection. Run Better Auth migrations on the copy.
2. Keep the original account IDs, customers, usage, welcome claims, webhook logs and license rows. If the deployment predates welcome claims, finish its old identity backfill before cutover. Resolve pending purchases and suspended or mismatched terms against provider records. Check for paid renewals missing from the old database. The converter cannot infer missing purchases.
3. For each active provider subscription including trials or access without credits, supply the verified user ID, subscription ID, period ID, start date and original product's plan key. Confirm the account's displayed plan and expiry against the provider first. Use the same identifiers as the 0.5 provider adapter. A local grant without a provider, subscription ID or credit period retains its existing access until expiry. It creates no payment or extra credits. A standalone wallet with no subscription uses the cutover time for its current grant.
4. On the copy, remove the obsolete account plan columns if present. Inspect actual index names first. The old required plan field can prevent creation of new accounts. Retain the frozen source for the converter.

```sql
DROP INDEX IF EXISTS "billingAccounts_plan_userId_idx";
DROP INDEX IF EXISTS "billingAccounts_planExpiresAt_idx";
ALTER TABLE "billingAccounts" DROP COLUMN "plan";
ALTER TABLE "billingAccounts" DROP COLUMN "planExpiresAt";
```

5. Call the converter once with the two initialized adapters. It loads the source accounts, wallets and receipts into memory and writes the new periods, receipts and account balances in one transaction. Allow enough memory for the snapshot. Reject a partial or nonempty target and start from a clean copy if verification fails.

```ts
await convertBilling(oldAdapter, oldPlugin.schema, newAdapter, cutoverDate, verifiedTerms);
```

6. Compare account ownership, active dates, balances, holds, counters, receipt references and refund totals. Exercise release, settlement, duplicate delivery, account creation and restart on a disposable clone. Keep the backup. Retire the copy's old billingWallets and billingCreditPayments tables only after parity. Switch Billing, Connector and app-specific queries together, then resume deliveries. To abort before reopening writes, discard the copy and resume the original service on the frozen source.

The [conversion tests](../tests/conversion.test.ts) exercise the mapping and rollback on both databases. No provider verification or destructive SQL runs inside the converter.
