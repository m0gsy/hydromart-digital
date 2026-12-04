-- A gallon approval is raised once per event. `ApprovalService.createOnce` read first and then
-- created, so two concurrent replays of the same ledger write could both raise it. Only the two
-- types whose subjectRef is an event uuid (the issue / return record id) are covered:
-- OPNAME_VARIANCE and COD_VARIANCE use a product or courier NAME and repeat legitimately.
--
-- Built ONLY when production data is already clean: a plain CREATE UNIQUE INDEX on dirty data
-- aborts `prisma migrate deploy` halfway and stalls every release behind it. Dirty data logs a
-- NOTICE and skips the index; createOnce still reads first and maps a unique violation to
-- "already exists" wherever the index exists. After a human resolves the duplicates, re-run
-- the statement by hand.
-- Index name for scripts/check-index-concurrency.mjs: approvals_once_per_event.
-- The table is tiny (8 rows on 2026-12-04), so the build is instant; no concurrent pre-build.
-- RERUNNABLE: guarded by IF NOT EXISTS and by the duplicate check.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "approvals"
    WHERE "type" IN ('GALLON_VARIANCE', 'DEPOSIT_REFUND') AND "subjectRef" IS NOT NULL
    GROUP BY "depotId", "type", "subjectRef" HAVING COUNT(*) > 1
  ) THEN
    RAISE NOTICE 'approvals_once_per_event skipped: duplicate gallon approvals exist';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "approvals_once_per_event"
      ON "approvals" ("depotId", "type", "subjectRef")
      WHERE "type" IN ('GALLON_VARIANCE', 'DEPOSIT_REFUND') AND "subjectRef" IS NOT NULL;
  END IF;
END $$;
