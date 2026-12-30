-- Owner decision 2026-12-30: an approved courier expense claim is paid in cash out of the
-- depot's till. Until that day an approval also credited the courier's earnings balance, and
-- the owner confirmed every such claim was already paid in cash at the depot. This reverses
-- each of those credits, so the same claim cannot be paid a second time by a withdrawal.
--
-- Matched on the credit's own "sourceRef" ('expense:<claim id>'), not on
-- expense_claims."ledgerEntryId": a credit that landed but was never linked to its claim is
-- still a credit. The reversal is keyed 'expense-cash:<claim id>' on the unique "sourceRef",
-- so running this twice adds nothing.
--
-- Data only: no table, column, index or type changes. The original credit stays; the pair
-- explains itself in the courier's ledger. Timestamps are naive UTC, as every column here.
INSERT INTO "courier_ledger_entries"
  ("id", "courierId", "depotId", "type", "amount", "description", "sourceRef", "occurredAt", "createdAt")
SELECT gen_random_uuid(),
       l."courierId",
       l."depotId",
       'ADJUSTMENT'::"CourierLedgerEntryType",
       -l."amount",
       'Koreksi: klaim sudah dibayar tunai di depot',
       'expense-cash:' || substr(l."sourceRef", 9),
       (now() AT TIME ZONE 'UTC'),
       (now() AT TIME ZONE 'UTC')
FROM "courier_ledger_entries" l
WHERE l."sourceRef" LIKE 'expense:%'
  AND l."amount" > 0
ON CONFLICT ("sourceRef") DO NOTHING;
