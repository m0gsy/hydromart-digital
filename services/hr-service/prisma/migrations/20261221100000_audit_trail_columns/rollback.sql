-- Rolls back 20261221100000_audit_trail_columns (hr-service, audit-trail program step 0).
-- Lossy only for the classification: longKeep is gone, the rows themselves stay.
-- Run it after the images are back on a release that does not read or write the column.
DROP TRIGGER IF EXISTS "audit_logs_guard_delete" ON "audit_logs";
DROP FUNCTION IF EXISTS audit_logs_guard_delete();
ALTER TABLE "audit_logs" DROP COLUMN IF EXISTS "longKeep";
