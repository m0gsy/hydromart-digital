-- Rollback for 20261211200000_order_is_pickup.
-- LOSSY: an app pick-up order becomes indistinguishable from a delivery order (same
-- placeholder address, no courier ever assigned), so the stalled-order sweep, the daily
-- COD column and the delivery metrics would count it as a delivery nobody dispatched.
-- Only roll back while no app pick-up order exists (pickupEnabled = 0 everywhere).
ALTER TABLE "orders" DROP COLUMN IF EXISTS "isPickup";
