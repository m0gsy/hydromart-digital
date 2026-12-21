-- Audit-trail program, step 0b (owner-approved plan, 21 Dec 2026): the index the next release's screens read by.
-- The `kind` column came one release ago (20261221100000_audit_trail_columns); a column and an index on it
-- cannot ship together, because deploy builds indexes (scripts/create-indexes.sh) BEFORE it migrates.
-- The screens filter by kind and sort by time, and page views will be most of the table, so the list
-- needs this to stay quick as they pile up.
--
-- The concurrent build is registered in scripts/create-indexes.sh under this very name, so on production the
-- index is already there and this statement is a no-op; it is the plain build for a fresh database.
-- RERUNNABLE: IF NOT EXISTS.
CREATE INDEX IF NOT EXISTS "audit_logs_kind_createdAt_idx" ON "audit_logs"("kind", "createdAt");
