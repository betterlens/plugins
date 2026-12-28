-- Existing PostgreSQL installations only. Back up the database before applying.
ALTER TABLE "billingLicenses"
  DROP COLUMN IF EXISTS "codeHash",
  DROP COLUMN IF EXISTS "encryptedCode",
  DROP COLUMN IF EXISTS "fingerprint",
  DROP COLUMN IF EXISTS "deviceName";
