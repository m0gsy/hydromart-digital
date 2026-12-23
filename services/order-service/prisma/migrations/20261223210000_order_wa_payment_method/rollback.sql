-- Rollback for 20261223210000_order_wa_payment_method.
-- LOSSY once any WhatsApp order exists: the order no longer says how it is paid, so the accept
-- gate would let a depot accept an unpaid QRIS order. Only roll back while waOrder = 0 at every
-- depot and no order has a waPaymentMethod.
ALTER TABLE "orders" DROP COLUMN IF EXISTS "waPaymentMethod";
