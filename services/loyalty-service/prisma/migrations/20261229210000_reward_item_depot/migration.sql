-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- The one depot that gives a reward; null = the network's, which is every row today. A franchise owner gets
-- rewards of their own depot (owner, 2026-12-29). TEXT like every other depot id in this database.
-- No index: the table holds a handful of rewards and is always read whole.
-- Additive: no code reads it yet, the release after this one does.
ALTER TABLE "reward_items" ADD COLUMN IF NOT EXISTS "depotId" TEXT;
