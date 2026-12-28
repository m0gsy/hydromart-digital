-- Rollback for 20261228120000_personal_content_retention: the four datasets lose their policy rows. Content that
-- was already removed under them does not come back.
DELETE FROM "retention_policies"
WHERE "dataset" IN ('export_files', 'webhook_payloads', 'support_tickets', 'reseller_photos');
