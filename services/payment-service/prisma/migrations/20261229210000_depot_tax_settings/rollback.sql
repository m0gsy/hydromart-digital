-- Rolls back 20261229210000_depot_tax_settings. NOT lossless: every depot's own tax and invoice settings are
-- dropped, and their invoices show the network's again.
DROP TABLE IF EXISTS "depot_tax_settings";
