-- Undo of 20261208160000_b2b_pondok_not_pesantren.
--
-- NOT lossless, and deliberately a no-op. The migration deleted up to 191 untouched B2B
-- prospects (banks, minimarts, dealers) that were filed as PESANTREN by mistake; their rows
-- were not kept. Putting them back would restore the wrong category, which is the bug this
-- fixed. If a deleted row is wanted, re-import its depot's candidate file from the area tool
-- (/dashboard/prospects/import): rows that are real prospects come back with the right category.
SELECT 1;
