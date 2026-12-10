BEGIN;

-- ============================================================
-- 20261031153000_remove_tax_rate_from_shops.sql
--
-- NO-OP BY DECISION: public.shops.tax_rate is RETAINED.
--
-- This migration originally dropped the column. It was changed (before it was
-- ever applied to production) because dropping it would permanently delete real
-- configuration: 16 production shops have tax_rate = 0.16 (16% VAT), set by hand,
-- and nothing else stores that setting. The column costs nothing to keep and
-- nothing in the application reads it any more (the receipt VAT breakdown that
-- used it was removed from the code on 2026-11-02), so removing it gains nothing.
--
-- The file name and timestamp are unchanged on purpose, so the migration order
-- and every environment's migration history stay valid. No data is modified,
-- no column is dropped, no table is created.
--
-- If VAT returns as a feature, design it deliberately (a per-shop settings
-- record, VAT stored on each sale) and migrate this value from here; do not
-- reuse this column as the long-term design.
-- ============================================================

COMMENT ON COLUMN public.shops.tax_rate IS
  'VAT rate as a fraction: 0.16 means 16% VAT. Retained configuration only: the application does not currently read or apply this field, and no sale calculation depends on it. Do not drop without archiving the values first.';

COMMIT;
