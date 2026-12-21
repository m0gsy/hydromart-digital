-- Rolls back 20261221120000_audit_logs_guard_update (auth-service): the trail's rows can be changed again.
DROP TRIGGER IF EXISTS "audit_logs_guard_update" ON "audit_logs";
DROP FUNCTION IF EXISTS audit_logs_guard_update();
