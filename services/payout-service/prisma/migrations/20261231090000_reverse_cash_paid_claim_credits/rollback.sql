-- Removes the reversals this migration posted, and nothing else: the original credits
-- ('expense:<claim id>') are untouched, so the balances return to what they were.
DELETE FROM "courier_ledger_entries" WHERE "sourceRef" LIKE 'expense-cash:%';
