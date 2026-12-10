-- Reverts 20261213100000_view_only_staff.sql: removes the guard triggers and the view-only key.
BEGIN;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            WHERE t.tgname = 'trg_aa_read_only_guard' AND NOT t.tgisinternal LOOP
    EXECUTE format('DROP TRIGGER trg_aa_read_only_guard ON public.%I', r.relname);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS public.enforce_not_read_only();

CREATE OR REPLACE FUNCTION public.staff_permission_keys()
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$ SELECT ARRAY['void_sales','manage_products','manage_prices','manage_purchases','adjust_stock','process_returns','delete_customers','view_reports']::text[] $$;

CREATE OR REPLACE FUNCTION public.member_can(p_role text, p_perms jsonb, p_perm text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_role IS NULL OR p_perm IS NULL                 THEN false
    WHEN p_role = 'owner'                                 THEN true
    WHEN NOT (p_perm = ANY (public.staff_permission_keys())) THEN false
    WHEN jsonb_typeof(p_perms -> p_perm) = 'boolean'      THEN (p_perms ->> p_perm)::boolean
    ELSE public.staff_permission_default(p_perm)
  END
$$;
-- Stored 'read_only' keys are ignored once the key is unknown again.
COMMIT;
