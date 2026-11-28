-- HD-24 PR-B: the campaign results read "every message of this campaign" (wa_messages by campaignId).
-- The column shipped one release earlier (20261203100000_wa_marketing). wa_messages is an existing table, so on
-- production this is built with CREATE INDEX CONCURRENTLY before the migration (scripts/create-indexes.sh, H-39);
-- this statement then finds it already there. On a fresh database it builds it on an empty table.
CREATE INDEX IF NOT EXISTS "wa_messages_campaignId_idx" ON "wa_messages"("campaignId");
