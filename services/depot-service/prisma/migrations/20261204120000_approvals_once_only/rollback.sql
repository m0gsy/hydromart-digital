-- Rollback for 20261204120000_approvals_once_only. Lossless: only the index goes; no row is touched.
DROP INDEX IF EXISTS "approvals_once_per_event";
