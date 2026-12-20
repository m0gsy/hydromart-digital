-- Rolls back 20261220120000_otp_token_request_ip (auth-service, AUTH-1).
-- Lossy: the request IPs recorded on OTP codes since are gone. The codes themselves stay.
-- Run it only after the images are back on a release whose schema has no requestIp: the AUTH-1
-- code reads and writes this column on every code it sends.
ALTER TABLE "otp_tokens" DROP COLUMN IF EXISTS "requestIp";
