-- Audit F-005: what Google Play says about the phone a delivery was handed over from. Same meaning as the
-- column on "attendance" (hr-service): recorded only, and NULL = the app did not ask.
-- RERUNNABLE: ADD COLUMN IF NOT EXISTS only, so applying it again changes nothing.
ALTER TABLE "proofs_of_delivery" ADD COLUMN IF NOT EXISTS "deviceIntegrity" TEXT;
