-- Rolls back 20261229210000_promotion_depot.
--
-- ORDER-SENSITIVE: without the column one depot's banner is shown to every customer, so those are switched
-- off before it goes. An image-only rollback that leaves the column shows them the same way: run the UPDATE.
UPDATE "promotions" SET "active" = false WHERE "depotId" IS NOT NULL;
ALTER TABLE "promotions" DROP COLUMN IF EXISTS "depotId";
