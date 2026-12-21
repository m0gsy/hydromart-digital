-- Notifications program, step 0 (owner-approved plan, 21 Dec 2026): a staff notification row will
-- say how many devices it was pushed to and on how many it arrived, so the HQ list can tell "sent"
-- from "reached someone's phone". Both are nullable with no default and no backfill: every row
-- written before the column has no count, and the code that writes and reads them ships one release
-- later (new-column rule).
-- RERUNNABLE: ADD COLUMN IF NOT EXISTS.
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "devices" INTEGER;
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "delivered" INTEGER;
