-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- The one depot that sells a product; null = the network's catalogue, which is every row today. A franchise
-- owner gets products of their own depot (owner, 2026-12-29).
-- No index: the table holds the catalogue (tens of rows) and is always read whole.
-- Additive: no code reads it yet, the release after this one does.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "depotId" UUID;
