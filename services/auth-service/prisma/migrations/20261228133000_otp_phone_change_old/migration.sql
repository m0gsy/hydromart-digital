-- Audit F-002: changing the login number will also ask for a code sent to the number the account has now.
-- A purpose of its own: a PHONE_CHANGE code proves the new number, this one the old, and neither may
-- stand in for the other. Ships one release ahead of the code; nothing existing changes.

-- AlterEnum
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'PHONE_CHANGE_OLD';
