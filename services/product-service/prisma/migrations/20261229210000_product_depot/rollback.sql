-- Rolls back 20261229210000_product_depot.
--
-- ORDER-SENSITIVE: without the column one depot's product reads as the whole network's, so those are taken
-- off sale before it goes. An image-only rollback that leaves the column reads them the same way: run the
-- UPDATE.
UPDATE "products" SET "active" = false WHERE "depotId" IS NOT NULL;
ALTER TABLE "products" DROP COLUMN IF EXISTS "depotId";
