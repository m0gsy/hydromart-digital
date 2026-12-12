-- RERUNNABLE: every statement is IF NOT EXISTS, so a retry after a deploy that died mid-migrate
-- is a no-op rather than a hand-resolved failure.
--
-- A voucher may cover several products, and may require a minimum number of covered units.
-- Additive: old code ignores both columns, and the default keeps its inserts valid.
ALTER TABLE "vouchers" ADD COLUMN IF NOT EXISTS "productIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "vouchers" ADD COLUMN IF NOT EXISTS "minUnits" INTEGER;
