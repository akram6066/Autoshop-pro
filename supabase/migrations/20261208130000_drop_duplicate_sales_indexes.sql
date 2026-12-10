-- =============================================================================
-- 20261208130000_drop_duplicate_sales_indexes.sql
--
-- public.sales carried THREE identical indexes on (shop_id, created_at DESC),
-- created by different earlier migrations. Every sale insert maintained all
-- three. Two are dropped; idx_sales_shop_id_created_at is kept, so every query
-- that used any of them still has the same index available.
--
-- DROP INDEX briefly takes a lock on sales, hence the short lock_timeout: if
-- the table is busy the migration fails cleanly and can simply be re-run.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_sales_shop_created;
DROP INDEX IF EXISTS public.idx_sales_shop_date;

COMMIT;
