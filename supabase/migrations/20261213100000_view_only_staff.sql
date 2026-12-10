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
    -- a view-only member holds no powers; only the reports switch still applies
    WHEN p_perm <> 'view_reports'
     AND COALESCE(jsonb_typeof(p_perms -> 'read_only') = 'boolean' AND (p_perms ->> 'read_only')::boolean, false)
                                                          THEN false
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

-- The owner's editor must show and re-save what the owner SET, not the effective value (which
-- is all-off while a member is view-only), so turning view-only off restores the earlier powers.
CREATE OR REPLACE FUNCTION public.staff_permission_stored(p_perms jsonb, p_perm text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN jsonb_typeof(p_perms -> p_perm) = 'boolean'
              THEN (p_perms ->> p_perm)::boolean
              ELSE public.staff_permission_default(p_perm) END
$$;
REVOKE ALL ON FUNCTION public.staff_permission_stored(jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_permission_stored(jsonb, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_member_permissions(p_shop_id uuid)
 RETURNS TABLE(user_id uuid, role user_role, permissions jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shop_members m
                  WHERE m.shop_id = p_shop_id AND m.user_id = auth.uid() AND m.role = 'owner') THEN
    RAISE EXCEPTION 'Only shop owners can view staff permissions' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT sm.user_id,
         sm.role,
         (SELECT jsonb_object_agg(k, public.staff_permission_stored(sm.permissions, k))
            FROM unnest(public.staff_permission_keys()) AS k)
    FROM public.shop_members sm
   WHERE sm.shop_id = p_shop_id
     AND sm.role <> 'owner';
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_member_permissions(p_shop_id uuid, p_user_id uuid, p_permissions jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller   uuid := auth.uid();
  v_target   public.user_role;
  v_current  jsonb;
  v_new      jsonb;
  v_key      text;
  v_value    jsonb;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF p_shop_id IS NULL OR p_user_id IS NULL OR p_permissions IS NULL
     OR jsonb_typeof(p_permissions) <> 'object' THEN
    RAISE EXCEPTION 'A shop, a member and a permissions object are required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.shop_members
   WHERE shop_id = p_shop_id AND user_id = v_caller AND role = 'owner'
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only shop owners can change staff permissions' USING ERRCODE = '42501';
  END IF;

  SELECT role, permissions INTO v_target, v_current
    FROM public.shop_members
   WHERE shop_id = p_shop_id AND user_id = p_user_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This user is not a member of this shop' USING ERRCODE = 'P0002';
  END IF;
  IF v_target = 'owner' THEN
    RAISE EXCEPTION 'Owners always have every permission' USING ERRCODE = '22023';
  END IF;

  FOR v_key, v_value IN SELECT * FROM jsonb_each(p_permissions) LOOP
    IF NOT (v_key = ANY (public.staff_permission_keys())) THEN
      RAISE EXCEPTION 'Unknown permission: %', left(v_key, 60) USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_value) <> 'boolean' THEN
      RAISE EXCEPTION 'Permission % must be true or false', v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- Every key, explicit: the value the owner last SET (or the default), overlaid with the request.
  SELECT jsonb_object_agg(k, COALESCE(p_permissions -> k, to_jsonb(public.staff_permission_stored(v_current, k))))
    INTO v_new
    FROM unnest(public.staff_permission_keys()) AS k;

  UPDATE public.shop_members
     SET permissions = v_new
   WHERE shop_id = p_shop_id AND user_id = p_user_id;

  INSERT INTO public.audit_logs (shop_id, user_id, event_type, entity_type, entity_id, payload, severity)
  VALUES (p_shop_id, v_caller, 'MEMBER_PERMISSIONS_CHANGE', 'shop_members', p_user_id,
          jsonb_build_object('member_id', p_user_id, 'before', v_current, 'after', v_new), 'info');

  RETURN v_new;
END;
$function$;

COMMIT;
