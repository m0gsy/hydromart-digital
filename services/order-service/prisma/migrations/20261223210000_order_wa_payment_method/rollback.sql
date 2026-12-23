-- Rollback for 20261223210000_order_wa_payment_method.
-- Roll back the code that reads the column FIRST: once schema.prisma names it, Prisma selects it in
-- every orders query, and dropping it makes each one fail (P2022, column does not exist).
-- LOSSY once any WhatsApp order exists: the order no longer says how it is paid, so the accept
-- gate would let a depot accept an unpaid QRIS order. Only roll back while no order has a
-- waPaymentMethod (WhatsApp ordering switched off: the per-depot setting waOrder, added with the
-- code, at 0 everywhere).
ALTER TABLE "orders" DROP COLUMN IF EXISTS "waPaymentMethod";
