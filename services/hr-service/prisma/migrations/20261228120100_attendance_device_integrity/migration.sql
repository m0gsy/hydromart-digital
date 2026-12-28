-- Audit F-005: what Google Play says about the phone each punch came from (the strongest device verdict it met,
-- or why there is none). Recorded only: no punch is refused on it. NULL = the app did not ask, which covers
-- every punch before this column, every older app, and a manual entry by HR.
-- RERUNNABLE: ADD COLUMN IF NOT EXISTS only, so applying it again changes nothing.
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "checkInIntegrity" TEXT;
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "checkOutIntegrity" TEXT;
