-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- Who closed a depot. A franchise owner may close and reopen their own depot (owner, 2026-12-29), but not
-- reopen one head office closed, and `active` alone cannot tell the two apart. Null = head office, which is
-- what every depot closed before this column is.
-- Additive: no code reads it yet, the release after this one does.
ALTER TABLE "depots" ADD COLUMN IF NOT EXISTS "closedBy" UUID;
