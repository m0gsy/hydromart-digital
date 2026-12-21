-- Audit-trail program: a row of the trail is never changed, by anyone, the service role included.
--
-- #1315 made a row too young to go undeletable. The other half of "the log cannot be altered" was only
-- a sentence on a screen: a service role could still UPDATE a row (the action, the actor, the time, the
-- outcome) and nothing would say so. Nothing in auth-service changes a row of this table: it inserts,
-- reads, and the retention sweep deletes rows that are due.
--
-- A migration that really must correct rows runs as the table's owner and lifts the guard for itself:
--   ALTER TABLE "audit_logs" DISABLE TRIGGER "audit_logs_guard_update"; ...; ALTER TABLE "audit_logs" ENABLE TRIGGER "audit_logs_guard_update";
--
-- RERUNNABLE: the function and trigger are replaced.

CREATE OR REPLACE FUNCTION audit_logs_guard_update() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_logs: a row of the trail is never changed (row %)', OLD."id"
    USING ERRCODE = 'restrict_violation';
END
$fn$;

DROP TRIGGER IF EXISTS "audit_logs_guard_update" ON "audit_logs";
CREATE TRIGGER "audit_logs_guard_update" BEFORE UPDATE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION audit_logs_guard_update();
