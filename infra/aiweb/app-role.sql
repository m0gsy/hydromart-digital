-- HD-9: ai_app, the AI web app's own role, given its attributes and the password .env holds
-- (AIWEB_DB_APP_PASSWORD). scripts/aiweb-deploy.sh pipes this file to psql as the superuser over
-- the db container's local socket only after the migration succeeded, right before it swaps the
-- app. Until a release gets that far, the database keeps the password the running app was
-- started with: a failed migration, or anything else before the swap, never locks it out, even
-- after the database container was recreated with a new password in its environment.
--
-- Row privileges only (roles.sql's default privileges), never a superuser, BYPASSRLS or owner:
-- /api/health answers 503 for any of those. The password comes from the container's environment
-- (\getenv), never from this file or a command line.

-- A failing statement carries the password; keep its text out of the server log.
SET log_min_error_statement = panic;

\getenv app_password AIWEB_DB_APP_PASSWORD

ALTER ROLE ai_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'app_password';

-- AI-15 (PR-S5): ai_site's grants, put back on every deploy after the migration (the views are its only reads).
-- Everything is taken away first, so a broader grant that crept in is undone; then exactly: SELECT on the two
-- views the site reads, SELECT/INSERT/UPDATE on the hit counts, EXECUTE on the claims view's two SECURITY DEFINER
-- helpers, the legal state (hydromart-ai #103) and the owner's site risk (#114): the view calls them as the reader, so
-- without the grant every page that reads a claim answers "permission denied". Each only if it exists (a release before
-- S1, #103 or #114).
\connect ai
DO $$
BEGIN
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ai_site;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ai_site;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ai_site;
  IF to_regclass('public.site_live_pages') IS NOT NULL THEN
    GRANT SELECT ON public.site_live_pages TO ai_site;
  END IF;
  IF to_regclass('public.site_live_claims') IS NOT NULL THEN
    GRANT SELECT ON public.site_live_claims TO ai_site;
  END IF;
  IF to_regclass('public.site_daily_hits') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON public.site_daily_hits TO ai_site;
  END IF;
  IF to_regprocedure('public.site_claim_legal_state(uuid, text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.site_claim_legal_state(uuid, text) TO ai_site;
  END IF;
  IF to_regprocedure('public.site_claim_site_cleared(uuid, text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.site_claim_site_cleared(uuid, text) TO ai_site;
  END IF;
END $$;
