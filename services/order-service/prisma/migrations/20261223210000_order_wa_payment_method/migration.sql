-- RERUNNABLE: ADD COLUMN IF NOT EXISTS, and the CHECK is dropped and re-added by name.
-- WhatsApp ordering (plan v3, HD-3a): how a WhatsApp order is paid. 'CASH' = the customer pays
-- the courier; 'QRIS' = the customer pays the depot's QRIS from the tracking link and the depot
-- confirms it. NULL = not a WhatsApp order (app, web, counter, subscription): every order that
-- exists today stays NULL, so nothing is backfilled.
-- The accept gate and the WhatsApp cancel route read it: a WhatsApp QRIS order cannot be accepted
-- before it is paid, and only WhatsApp orders can be cancelled from WhatsApp.
-- Ships one release ahead of the code that writes and reads it (new-column rule).
-- Locking: prisma migrate deploy runs this file as one transaction, so "orders" is locked
-- exclusively until it commits. That is milliseconds here: the column is new and all NULL, so the
-- CHECK has nothing to scan for. Do not copy this shape onto a large table expecting it not to block.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "waPaymentMethod" TEXT;

ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_waPaymentMethod_check";
ALTER TABLE "orders" ADD CONSTRAINT "orders_waPaymentMethod_check"
  CHECK ("waPaymentMethod" IN ('CASH', 'QRIS'));
