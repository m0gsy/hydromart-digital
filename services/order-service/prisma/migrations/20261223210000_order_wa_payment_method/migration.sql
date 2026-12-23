-- WhatsApp ordering (plan v3, HD-3a): how a WhatsApp order is paid. 'CASH' = the customer pays
-- the courier; 'QRIS' = the customer pays the depot's QRIS from the tracking link and the depot
-- confirms it. NULL = not a WhatsApp order (app, web, counter, subscription): every order that
-- exists today stays NULL, so nothing is backfilled.
-- The accept gate and the WhatsApp cancel route read it: a WhatsApp QRIS order cannot be accepted
-- before it is paid, and only WhatsApp orders can be cancelled from WhatsApp.
-- Ships one release ahead of the code that writes and reads it (new-column rule).
-- RERUNNABLE: ADD COLUMN IF NOT EXISTS, and the CHECK is dropped and re-added by name.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "waPaymentMethod" TEXT;

ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_waPaymentMethod_check";
-- NOT VALID first, then VALIDATE: the ADD takes only a brief lock and the scan that proves every
-- row passes (all NULL today) runs under a lock that lets reads and writes continue.
ALTER TABLE "orders" ADD CONSTRAINT "orders_waPaymentMethod_check"
  CHECK ("waPaymentMethod" IN ('CASH', 'QRIS')) NOT VALID;
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_waPaymentMethod_check";
