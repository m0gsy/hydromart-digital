-- Rolls back 20261229210000_reward_item_depot.
--
-- ORDER-SENSITIVE: without the column one depot's reward can be claimed at every depot, so those are switched
-- off before it goes (claims already made stay valid). An image-only rollback that leaves the column offers
-- them the same way: run the UPDATE.
UPDATE "reward_items" SET "active" = false WHERE "depotId" IS NOT NULL;
ALTER TABLE "reward_items" DROP COLUMN IF EXISTS "depotId";
