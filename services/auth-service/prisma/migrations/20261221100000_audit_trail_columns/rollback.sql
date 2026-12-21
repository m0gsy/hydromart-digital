-- Rolls back 20261221100000_audit_trail_columns (auth-service, audit-trail program step 0).
-- Lossy only for the two classifications: kind and longKeep are gone, the rows themselves stay.
-- Run it after the images are back on a release that does not read or write either column.
DROP TRIGGER IF EXISTS "audit_logs_guard_delete" ON "audit_logs";
DROP FUNCTION IF EXISTS audit_logs_guard_delete();
ALTER TABLE "audit_logs" DROP COLUMN IF EXISTS "longKeep";
ALTER TABLE "audit_logs" DROP COLUMN IF EXISTS "kind";
