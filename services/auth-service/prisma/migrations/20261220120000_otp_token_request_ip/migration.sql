-- AUTH-1 (audit 20 Dec, owner decision): the daily OTP quota counted per phone number only, so
-- anybody who knew a number could spend its whole day of codes and lock the owner out of
-- logging in. The next release caps codes per (number, requesting IP) as well as per number in
-- total, and needs to know which IP asked for each code.
-- requestIp: the client IP the code was requested from (x-forwarded-for from a trusted proxy),
-- for the per-IP count only. Nullable, no default, no backfill: older codes have no IP, expire
-- within minutes, and the code before this release never reads the column.
-- Ships one release ahead of the code that writes it (new-column rule).
-- RERUNNABLE: ADD COLUMN IF NOT EXISTS.
ALTER TABLE "otp_tokens" ADD COLUMN IF NOT EXISTS "requestIp" VARCHAR(64);
