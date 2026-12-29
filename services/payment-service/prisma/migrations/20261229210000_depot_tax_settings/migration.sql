-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- A depot's own tax and invoice settings, for a franchise owner who is a different company from the network's
-- (owner, 2026-12-29). A depot with no row here uses "tax_settings". Its own table, because "tax_settings"
-- is read as "the one row there is", by the release before this one too.
-- Additive: no code reads it yet, the release after this one does.
CREATE TABLE IF NOT EXISTS "depot_tax_settings" (
    "depotId" UUID NOT NULL,
    "ppnPercent" DECIMAL(5,2) NOT NULL,
    "priceIncludesTax" BOOLEAN NOT NULL DEFAULT true,
    "taxRounding" TEXT NOT NULL DEFAULT 'HALF_UP',
    "invoiceFormat" TEXT NOT NULL,
    "companyName" TEXT NOT NULL,
    "npwp" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "depot_tax_settings_pkey" PRIMARY KEY ("depotId")
);
