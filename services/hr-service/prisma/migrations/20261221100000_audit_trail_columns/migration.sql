-- Audit-trail program, step 0 (owner-approved plan, 21 Dec 2026): the HR trail learns which rows are
-- pay records and must be kept 3650 days, and refuses early deletion. HR rows are all changes (or
-- refused attempts), so there is no `kind` column here. Nothing reads `longKeep` yet; the code that
-- does ships one release later (new-column rule).
--
-- The pattern below is the SAME text as HR_LONG_KEEP in packages/platform/src/nest/audit-rules.ts;
-- a test there reads this file and fails when they differ. Change one, change both.
--
-- RERUNNABLE: IF NOT EXISTS on the column, the UPDATE only touches rows still on the default, and
-- the function and trigger are replaced.

ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "longKeep" BOOLEAN NOT NULL DEFAULT false;

-- Pay, loans, allowances, bonuses, HR settings and the employee record that carries the pay rate.
-- The action reads "POST payroll/:id/approve", or "DENIED PATCH employees/:id" for a refused attempt.
UPDATE "audit_logs" SET "longKeep" = true
WHERE "longKeep" = false
  AND "action" ~* '^(DENIED )?(POST|PUT|PATCH|DELETE) (payroll|bonuses|bonus-rules|deductions|allowances|loans|loan-requests|hr/settings|employee-legal-entities|employees($|/import|/:id($|/account)))';

-- A row that is too young to go cannot be deleted, by anyone, the service role included. The
-- retention sweep deletes by age and is changed (next step) to ask only for rows that are due;
-- until then it never reaches a row this guard would refuse, because the oldest row is months old.
CREATE OR REPLACE FUNCTION audit_logs_guard_delete() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."longKeep" THEN
    IF OLD."at" > (now() AT TIME ZONE 'UTC') - interval '3650 days' THEN
      RAISE EXCEPTION 'audit_logs: a pay row is kept 3650 days (row %)', OLD."id"
        USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF OLD."at" > (now() AT TIME ZONE 'UTC') - interval '365 days' THEN
    RAISE EXCEPTION 'audit_logs: a row is kept at least 365 days (row %)', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$fn$;

DROP TRIGGER IF EXISTS "audit_logs_guard_delete" ON "audit_logs";
CREATE TRIGGER "audit_logs_guard_delete" BEFORE DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION audit_logs_guard_delete();
