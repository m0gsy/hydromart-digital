-- RERUNNABLE: HD-24 (WhatsApp promo on number 1), schema one release before its reader.
-- Expand-only: nullable columns, no default, so nothing is rewritten and every existing row reads NULL.
-- No index here: wa_messages is an existing table, so the campaignId index goes through scripts/create-indexes.sh
-- in the release AFTER this column is live (the deploy builds indexes before it migrates).
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "waTemplate" TEXT;
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "offerVoucherId" TEXT;
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "offerSnapshot" JSONB;
ALTER TABLE "wa_messages" ADD COLUMN IF NOT EXISTS "campaignId" TEXT;
