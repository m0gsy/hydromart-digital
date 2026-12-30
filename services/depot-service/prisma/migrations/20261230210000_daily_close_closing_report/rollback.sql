-- Rolls back 20261230210000_daily_close_closing_report. A day closed with a closing report
-- stays closed; its frozen report and the cash it recorded as handed in are lost.
ALTER TABLE "depot_daily_closes" DROP COLUMN IF EXISTS "closingReport";
ALTER TABLE "depot_daily_closes" DROP COLUMN IF EXISTS "depositedCashIdr";
ALTER TABLE "depot_daily_closes" DROP COLUMN IF EXISTS "expectedDepositIdr";
