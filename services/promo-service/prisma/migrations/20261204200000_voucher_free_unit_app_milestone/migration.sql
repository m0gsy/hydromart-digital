-- RERUNNABLE: every statement is IF NOT EXISTS, so a retry after a deploy that died mid-migrate
-- is a no-op rather than a hand-resolved failure.
--
-- Galon ke-6: a FREE_UNIT discount type (N free units of the scoped product), an app-only flag,
-- and the auto-grant threshold. Additive: old code ignores both columns and never writes
-- FREE_UNIT, so the rebuild window with a mix of old and new images is safe.
-- Note for future work: VoucherRequest has no create/approve route (CA-2-42); if one returns it
-- must refuse FREE_UNIT, because the request form has no scope fields.
ALTER TYPE "DiscountType" ADD VALUE IF NOT EXISTS 'FREE_UNIT';
ALTER TABLE "vouchers" ADD COLUMN IF NOT EXISTS "appOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "vouchers" ADD COLUMN IF NOT EXISTS "grantAfterAppGallons" INTEGER;
