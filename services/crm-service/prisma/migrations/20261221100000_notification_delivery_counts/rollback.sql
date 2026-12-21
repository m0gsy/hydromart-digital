-- Rolls back 20261221100000_notification_delivery_counts (crm-service).
-- Lossy: the device counts recorded since are gone. The notifications themselves stay.
-- Run it after the images are back on a release that does not read or write either column.
ALTER TABLE "notifications" DROP COLUMN IF EXISTS "delivered";
ALTER TABLE "notifications" DROP COLUMN IF EXISTS "devices";
