-- Lossless: an index carries no data. Roll the code back first (the campaign results are the only reader).
DROP INDEX IF EXISTS "wa_messages_campaignId_idx";
