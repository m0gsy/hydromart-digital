-- Rollback for 20261203100000_wa_marketing (HD-24). Drops the WhatsApp campaign columns; nothing reads them yet.
-- Roll the code back first (the release before this one never reads them), then run this.
ALTER TABLE "wa_messages" DROP COLUMN IF EXISTS "campaignId";
ALTER TABLE "campaigns" DROP COLUMN IF EXISTS "offerSnapshot";
ALTER TABLE "campaigns" DROP COLUMN IF EXISTS "offerVoucherId";
ALTER TABLE "campaigns" DROP COLUMN IF EXISTS "waTemplate";
