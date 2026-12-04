-- Rolls back 20261204200000_voucher_free_unit_app_milestone.
--
-- ORDER-SENSITIVE, same shape as 0006_voucher_free_shipping. Postgres cannot drop one enum value,
-- so FREE_UNIT vouchers are DEACTIVATED and re-typed (choosing a replacement discount is a
-- business decision, not a migration's). App-only vouchers are deactivated BEFORE the flag is
-- dropped, otherwise they would become spendable at the till.
UPDATE "vouchers" SET "active" = false WHERE "appOnly" = true;
UPDATE "vouchers"
SET "active" = false, "discountType" = 'FIXED', "value" = 0
WHERE "discountType" = 'FREE_UNIT';
ALTER TABLE "vouchers" DROP COLUMN IF EXISTS "grantAfterAppGallons";
ALTER TABLE "vouchers" DROP COLUMN IF EXISTS "appOnly";
-- The unused 'FREE_UNIT' label is deliberately LEFT on the enum type (dropping a label means
-- recreating the type and rewriting every column that uses it, under a lock).
