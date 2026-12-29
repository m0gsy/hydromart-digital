-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- The one depot a banner is shown for; null = every depot, which is every row today. A franchise owner gets
-- banners of their own depot (owner, 2026-12-29).
-- No index: the table holds a handful of banners and is always read whole.
-- Additive: no code reads it yet, the release after this one does.
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "depotId" UUID;
