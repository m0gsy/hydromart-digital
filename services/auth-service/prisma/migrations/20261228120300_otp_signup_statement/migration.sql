-- Audit F-021: what the sign-up screen said and the person ticked, kept with the code that request sent. It
-- reaches "consent_records" only once that code is typed in, so nobody can state something on a number that is
-- not theirs. NULL = the request made no statement, which covers every code before this column.
-- RERUNNABLE: ADD COLUMN IF NOT EXISTS only, so applying it again changes nothing.
ALTER TABLE "otp_tokens" ADD COLUMN IF NOT EXISTS "signupStatement" JSONB;
