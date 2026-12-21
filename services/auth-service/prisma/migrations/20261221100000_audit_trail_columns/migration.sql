-- Audit-trail program, step 0 (owner-approved plan, 21 Dec 2026): the central trail learns what kind
-- of event a row is and how long it must be kept. Nothing reads these columns yet; the code that
-- writes and reads them ships one release later (new-column rule), so this migration only adds
-- them, sorts the rows already there, and guards the table against early deletion.
--
--   kind      CHANGE (a write someone made, the default), INTENT (the row written BEFORE a money
--             action runs), VIEW, DOWNLOAD, REFUSED (a 403), LOGIN (sign-in, OTP, tokens).
--   longKeep  true for money, price, pay and access changes: kept 3650 days. Every other row is
--             kept at least 365 days (the retention console's own floor) and normally 730.
--
-- The two patterns below are the SAME text as LONG_KEEP and NOT_LONG_KEEP in
-- packages/platform/src/nest/audit-rules.ts (written in the step that starts writing the columns);
-- a test there reads this file and fails when they differ. Change one, change both.
--
-- No index on kind here: a migration may not add a column and index it in the same release (deploy
-- builds indexes before it migrates). The index is the next release's migration, one release before
-- the code that filters by kind.
--
-- RERUNNABLE: IF NOT EXISTS on the columns, the UPDATEs only touch rows still on the
-- default, and the function and trigger are replaced.

ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'CHANGE';
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "longKeep" BOOLEAN NOT NULL DEFAULT false;

-- Sign-in, OTP and token rows (auth-service writes these itself).
UPDATE "audit_logs" SET "kind" = 'LOGIN'
WHERE "kind" = 'CHANGE'
  AND ("action" ~ '^auth\.(register|otp|login|token|logout|handoff|machine)(\.|_|$)'
    OR "action" ~ '^auth\.totp\.(enrolment_started|enrolled|failed|recovery_code_used)$');

-- Fail-closed reads and exports that were already recorded by name.
UPDATE "audit_logs" SET "kind" = 'VIEW'
WHERE "kind" = 'CHANGE' AND "action" IN ('dashboard.ai-read.money.requested', 'ai.crm.legacy-applications.read');

UPDATE "audit_logs" SET "kind" = 'DOWNLOAD'
WHERE "kind" = 'CHANGE' AND "action" IN ('b2b.prospect.export', 'depot.export');

-- The row written before a change by the AI web or a machine account ("<action>.requested").
UPDATE "audit_logs" SET "kind" = 'INTENT'
WHERE "kind" = 'CHANGE' AND "action" ~ '\.requested$' AND ("metadata"->>'via') IS NOT NULL;

-- Money, price, pay and access: kept 3650 days.
UPDATE "audit_logs" SET "longKeep" = true
WHERE "longKeep" = false
  AND "kind" IN ('CHANGE', 'INTENT')
  AND "action" ~* '(^|[.-])(payments?|payout|refund|withdraw|bank|commission|earning|expenses?|partner-?bills?|settle|cash|daily-close|monthly-close|reopen|fixed-?cost|pric|wholesale|promo|voucher|reward|loyalty|tax|qris|purchase-orders?|inventory|stock-transfers?|void|sales-import|resellers?[.](created|changed|import)|settings|legal-entit|approvals|depots[.](owners|created|changed)|bonus|allowance|deduction|loan|kasbon|salary|payroll|access[.]|staff|totp|api-keys?|security-policy|feature-flags?|system-settings|retention|policy-changes?|webhooks?|data-requests?|roles?|phone\.change)'
  AND "action" !~* 'payment-methods|whatsapp[.](me|webhook|opt|contact)|notification-prefs|[.](quote|identify|simulate|preview|for-orders|by-phone|reroute-preview)([.]|$)';

-- A row that is too young to go cannot be deleted, by anyone, the service roles included. The
-- retention sweep deletes by age and is changed (next step) to ask only for rows that are due;
-- until then it never reaches a row this guard would refuse, because the oldest row is months old.
CREATE OR REPLACE FUNCTION audit_logs_guard_delete() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."longKeep" THEN
    IF OLD."createdAt" > (now() AT TIME ZONE 'UTC') - interval '3650 days' THEN
      RAISE EXCEPTION 'audit_logs: a money or access row is kept 3650 days (row %)', OLD."id"
        USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF OLD."createdAt" > (now() AT TIME ZONE 'UTC') - interval '365 days' THEN
    RAISE EXCEPTION 'audit_logs: a row is kept at least 365 days (row %)', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$fn$;

DROP TRIGGER IF EXISTS "audit_logs_guard_delete" ON "audit_logs";
CREATE TRIGGER "audit_logs_guard_delete" BEFORE DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION audit_logs_guard_delete();
