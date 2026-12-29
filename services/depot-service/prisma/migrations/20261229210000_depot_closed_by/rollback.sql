-- Rolls back 20261229210000_depot_closed_by. A depot its owner closed stays closed, and reads as closed by
-- head office: only head office can open it again.
ALTER TABLE "depots" DROP COLUMN IF EXISTS "closedBy";
