-- RERUNNABLE: ADD COLUMN IF NOT EXISTS, and the UPDATE only ever sets the same rows to the same
-- value, so a deploy retried after a partial failure is a no-op rather than an error.
--
-- "Ambil sendiri": the customer collects the goods at the depot. Two ways in: a counter pick-up
-- (isWalkIn, born COMPLETED) and, from this release, an APP order placed as pick-up
-- (isWalkIn = false, CREATED -> CONFIRMED -> handed over at the counter). isWalkIn says WHO rang
-- the sale up; isPickup says HOW the goods leave the depot, so the two are separate.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "isPickup" BOOLEAN NOT NULL DEFAULT false;

-- Every counter pick-up so far is a pick-up. The only mark it carries is the address snapshot the
-- walk-in path writes (COUNTER_PICKUP_ADDRESS in order.service.ts); a counter delivery carries a
-- real address and stays isPickup = false.
UPDATE "orders" SET "isPickup" = true
WHERE "isWalkIn" = true AND "addressLine" = 'Ambil langsung di depot';
