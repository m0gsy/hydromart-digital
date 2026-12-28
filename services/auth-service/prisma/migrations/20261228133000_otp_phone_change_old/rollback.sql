-- Reverses 20261228133000_otp_phone_change_old, as far as it can be reversed.
--
-- The value stays, as in 20260825120000_otp_phone_change: Postgres has no `ALTER TYPE ... DROP VALUE`, an
-- unused value is inert, and the ADD VALUE is `IF NOT EXISTS`. Codes still waiting are deleted: the
-- endpoint that spends them is gone with the code.
DELETE FROM "otp_tokens" WHERE "purpose" = 'PHONE_CHANGE_OLD';
