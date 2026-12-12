-- Rolls back 20261212220000_voucher_products_min_units.
--
-- ORDER-SENSITIVE: without these columns a several-product voucher reads as a whole-order one, and
-- a "beli N galon" voucher loses its condition, so both are DEACTIVATED before the columns go.
-- An image-only rollback that leaves the columns in place reads them the same way: run the UPDATE.
UPDATE "vouchers" SET "active" = false WHERE cardinality("productIds") > 0 OR "minUnits" IS NOT NULL;
ALTER TABLE "vouchers" DROP COLUMN IF EXISTS "minUnits";
ALTER TABLE "vouchers" DROP COLUMN IF EXISTS "productIds";
