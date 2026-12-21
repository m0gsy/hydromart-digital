-- Rolls back 20261221110000_audit_logs_kind_index (auth-service). Lossless: an index carries no data.
-- The audit screens get slower as the table grows, and nothing else reads it.
DROP INDEX IF EXISTS "audit_logs_kind_createdAt_idx";
