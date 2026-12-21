-- Audit-trail program: a row of the HR trail is never changed, except for the snapshots the scrub of a departed
-- employee empties.
--
-- #1315 made a row too young to go undeletable. The other half of "the log cannot be altered" was only a sentence
-- on a screen. The one thing hr-service legitimately changes on a row is `before` and `after` (the personal data
-- of a person who left, rewritten to null by the employee scrub, HR-2); who did what, to what, from where and when
-- is never rewritten.
--
-- RERUNNABLE: the function and trigger are replaced.

CREATE OR REPLACE FUNCTION audit_logs_guard_update() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF (NEW."id", NEW."actorId", NEW."action", NEW."entity", NEW."entityId", NEW."ip", NEW."longKeep", NEW."at")
     IS DISTINCT FROM
     (OLD."id", OLD."actorId", OLD."action", OLD."entity", OLD."entityId", OLD."ip", OLD."longKeep", OLD."at") THEN
    RAISE EXCEPTION 'audit_logs: only the before/after snapshots of a row may be scrubbed (row %)', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS "audit_logs_guard_update" ON "audit_logs";
CREATE TRIGGER "audit_logs_guard_update" BEFORE UPDATE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION audit_logs_guard_update();
