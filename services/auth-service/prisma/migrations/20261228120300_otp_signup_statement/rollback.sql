-- Rollback for 20261228120300_otp_signup_statement: drops the statements of codes not typed in yet. Nothing else reads them.
ALTER TABLE "otp_tokens" DROP COLUMN IF EXISTS "signupStatement";
