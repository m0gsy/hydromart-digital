-- Audit F-018: four places keep people's data with no end date. Windows are the audit's proposal; head
-- office can change them on the retention screen, and the lawyer list (docs/LEGAL_OPEN_ITEMS.md) covers them.
--   export_files       30 days: the rendered report inside an export log. The log row stays.
--   webhook_payloads   90 days: what a partner was sent (a recipient's name). The delivery row stays.
--   support_tickets    24 months after the ticket was closed: phone number, subject and messages. The row stays.
--   reseller_photos    30 days after an agen was stopped: the registration photo, which can be an ID card.
-- Policy rows only, one release ahead of the code that acts on them: until then these read UNENFORCED on
-- purpose. Registering an executor for a route that does not exist would make every sweep FAIL instead.
--
-- RERUNNABLE: each row is inserted only when its dataset is absent, and the id is generated rather than literal.
INSERT INTO "retention_policies" ("id", "dataset", "windowLabel", "windowDays", "dataClass", "updatedAt")
SELECT gen_random_uuid()::text, v.dataset, v.label, v.days, 'OPERATIONAL', NOW()
FROM (VALUES
  ('export_files', '30 hari (isi file ekspor; catatan ekspornya tetap ada)', 30),
  ('webhook_payloads', '90 hari (isi webhook ke mitra; catatan kirimnya tetap ada)', 90),
  ('support_tickets', '24 bulan sejak tiket ditutup (nomor telepon dan isi percakapan)', 730),
  ('reseller_photos', '30 hari sejak agen dihentikan (foto pendaftaran agen)', 30)
) AS v(dataset, label, days)
WHERE NOT EXISTS (
  SELECT 1 FROM "retention_policies" r WHERE r."dataset" = v.dataset
);
