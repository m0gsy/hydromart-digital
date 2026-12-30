-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- The nightly closing report (docs/superpowers/specs/2026-12-30-closing-report-design.md).
-- What a depot should have handed in, what it did hand in, and the whole report as it stood
-- when the day was closed. All three are null on every day closed before this.
-- Additive: no code reads them yet, the release after this one does.
ALTER TABLE "depot_daily_closes" ADD COLUMN IF NOT EXISTS "expectedDepositIdr" INTEGER;
ALTER TABLE "depot_daily_closes" ADD COLUMN IF NOT EXISTS "depositedCashIdr" INTEGER;
ALTER TABLE "depot_daily_closes" ADD COLUMN IF NOT EXISTS "closingReport" JSONB;
