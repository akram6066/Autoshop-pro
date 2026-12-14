-- Rolls back 20261213100000_shop_transfer_requests.sql.
-- Pending requests and the approval trail are DELETED with the table. Transfers that were
-- already approved stay: their stock movements, stock_transfers rows and ledger rows are untouched.
BEGIN;

DROP FUNCTION IF EXISTS public.cancel_shop_transfer(uuid);
DROP FUNCTION IF EXISTS public.reject_shop_transfer(uuid, text);
DROP FUNCTION IF EXISTS public.approve_shop_transfer(uuid, uuid);
DROP FUNCTION IF EXISTS public.request_shop_transfer(uuid, uuid, uuid, uuid, uuid, integer, text);
DROP FUNCTION IF EXISTS public.list_transfer_destinations(uuid);
DROP FUNCTION IF EXISTS public.shops_share_owner(uuid, uuid);
DROP TABLE IF EXISTS public.shop_transfer_requests;

-- Remove the permission key again; stored {"approve_transfers": ...} entries become ignored.
CREATE OR REPLACE FUNCTION public.staff_permission_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT ARRAY[
    'void_sales',
    'manage_products',
    'manage_prices',
    'manage_purchases',
    'adjust_stock',
    'process_returns',
    'delete_customers',
    'view_reports'
  ]::text[]
$$;

COMMIT;
