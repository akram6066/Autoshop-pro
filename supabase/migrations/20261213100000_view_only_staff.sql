-- =============================================================================
-- View-only staff
--
-- An owner can mark a staff member "view only": they can open and read the shop
-- but change nothing. Enforced in the DATABASE by one row trigger on every table
-- a shop's data is written to, so it also covers the SECURITY DEFINER functions
-- (record_sale, manage_product, transfer_stock, ...): they run as the caller's
-- JWT, so auth.uid() is still the view-only member and the trigger refuses.
--
--   * stored as the permissions key 'read_only' (default false). public.member_can
--     answers it for STAFF ONLY: an owner is never view-only.
--   * service_role / cron / migrations have no auth.uid(), so they are untouched.
--   * not guarded on purpose: profiles (own profile + last active shop),
--     shop_notifications (mark as read), audit_logs / admin_logs (side-effect
--     records), contact_inquiries, sync_queue, and owner-only tables (shops,
--     shop_members, shop_invites, categories, billing).
-- Rollback: supabase/rollbacks/20261213100000_view_only_staff_rollback.sql
-- =============================================================================
BEGIN;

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
    'view_reports',
    'read_only'
  ]::text[]
$$;

CREATE OR REPLACE FUNCTION public.member_can(
  p_role  text,
  p_perms jsonb,
  p_perm  text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_role IS NULL OR p_perm IS NULL                 THEN false
    -- view-only is a restriction, not a power: staff only, never an owner
    WHEN p_perm = 'read_only'                             THEN
      p_role = 'staff' AND COALESCE(jsonb_typeof(p_perms -> 'read_only') = 'boolean' AND (p_perms ->> 'read_only')::boolean, false)
    WHEN p_role = 'owner'                                 THEN true
    WHEN NOT (p_perm = ANY (public.staff_permission_keys())) THEN false
    WHEN jsonb_typeof(p_perms -> p_perm) = 'boolean'      THEN (p_perms ->> p_perm)::boolean
    ELSE public.staff_permission_default(p_perm)
  END
$$;

-- p_args: [0] columns on the row holding a shop id (comma list, may be empty)
--         [1] parent table, [2] fk column on the row, [3] shop columns on the parent
CREATE OR REPLACE FUNCTION public.enforce_not_read_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_rows  jsonb[] := ARRAY[]::jsonb[];
  v_shops uuid[]  := ARRAY[]::uuid[];
  v_row   jsonb;
  v_par   jsonb;
  v_col   text;
  v_val   text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN v_rows := v_rows || to_jsonb(OLD); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN v_rows := v_rows || to_jsonb(NEW); END IF;

  FOREACH v_row IN ARRAY v_rows LOOP
    FOREACH v_col IN ARRAY string_to_array(COALESCE(NULLIF(TG_ARGV[0], ''), ''), ',') LOOP
      v_val := v_row ->> v_col;
      IF v_val IS NOT NULL THEN v_shops := v_shops || v_val::uuid; END IF;
    END LOOP;
    IF TG_ARGV[1] IS NOT NULL AND (v_row ->> TG_ARGV[2]) IS NOT NULL THEN
      EXECUTE format('SELECT to_jsonb(p) FROM public.%I p WHERE p.id = $1', TG_ARGV[1])
        INTO v_par USING (v_row ->> TG_ARGV[2])::uuid;
      IF v_par IS NOT NULL THEN
        FOREACH v_col IN ARRAY string_to_array(TG_ARGV[3], ',') LOOP
          v_val := v_par ->> v_col;
          IF v_val IS NOT NULL THEN v_shops := v_shops || v_val::uuid; END IF;
        END LOOP;
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM public.shop_members sm
     WHERE sm.user_id = v_uid
       AND sm.shop_id = ANY (v_shops)
       AND public.member_can(sm.role::text, sm.permissions, 'read_only')
  ) THEN
    RAISE EXCEPTION 'This account is view-only. Ask the shop owner to change it.' USING ERRCODE = '42501';
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_not_read_only() FROM PUBLIC, anon, authenticated;

-- Tables with a shop_id column
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'customer_payments','customer_returns','customers','inventory_costs','inventory_levels',
    'inventory_movements','products','purchase_orders','purchase_receipts','rooms','sales',
    'stock_movements','stock_targets','supplier_opening_balances','supplier_payments',
    'supplier_products','suppliers'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.%I', t);
    EXECUTE format('CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only(%L)', t, 'shop_id');
  END LOOP;
END $$;

-- Tables that reach the shop through a parent row or two shop columns
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.sale_items;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('', 'sales', 'sale_id', 'shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.product_variants;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('', 'products', 'product_id', 'shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.po_items;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.po_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('', 'purchase_orders', 'po_id', 'shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.purchase_receipt_items;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_receipt_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('', 'purchase_receipts', 'receipt_id', 'shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.stock_transfers;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.stock_transfers
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('from_shop_id,to_shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.stock_transfer_items;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.stock_transfer_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('', 'stock_transfers', 'transfer_id', 'from_shop_id,to_shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.transfers;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.transfers
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('source_shop_id,dest_shop_id');
DROP TRIGGER IF EXISTS trg_aa_read_only_guard ON public.transfer_items;
CREATE TRIGGER trg_aa_read_only_guard BEFORE INSERT OR UPDATE OR DELETE ON public.transfer_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_not_read_only('', 'transfers', 'transfer_id', 'source_shop_id,dest_shop_id');

COMMIT;
