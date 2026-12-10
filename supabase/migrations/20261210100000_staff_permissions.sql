BEGIN;

-- =============================================================================
-- 20261210100000_staff_permissions.sql
--
-- Per-staff permissions. The shop owner decides, member by member, which of the
-- actions that used to be owner-only a staff member may also do (void a sale,
-- delete products, set prices, run purchasing, ...) and which everyday actions
-- they may NOT do (adjust stock, process returns, delete customers).
--
-- Model
--   shop_members.permissions  jsonb object {permission_key: boolean}.
--   A key that is missing means "the default for that permission". Defaults are
--   chosen so that NOTHING CHANGES for existing members the day this is applied:
--     * owner-only today  -> default OFF  (void_sales, manage_products,
--                            manage_prices, manage_purchases, view_reports)
--     * open to staff today -> default ON  (adjust_stock, process_returns,
--                            delete_customers)
--   An owner always has every permission and cannot be limited.
--
-- Enforcement is in the database, not just the screens:
--   * public.member_can(role::text, permissions, key)   pure rule, usable inside a row
--   * public.has_shop_permission(shop, key)       the caller's rule for a shop
--   * the owner-only RPCs and RLS policies below now ask for the matching key
--   * three everyday actions get a NEW gate (stock adjustments + transfers,
--     customer returns, customer deletion) and two report RPCs a view_reports gate
--
-- Changing the existing RPCs: every function below is patched IN PLACE from its
-- live definition with exact-text replacements. Each replacement states how many
-- times its text must occur; any other count (the function was edited by hand, or
-- is not the definition this migration was written against) aborts the whole
-- migration with "nothing changed". Running it again is a no-op.
--
-- Not in scope on purpose: shop settings, rooms, team management (invite, remove,
-- change role), shop deletion and billing stay owner-only.
-- Note: view_reports is enforced for the two product-analytics RPCs and in the
-- app. Staff can still read their own shop's sales rows (the POS needs them), so
-- it is a visibility rule for the reports screens, not a data-secrecy boundary.
-- =============================================================================

-- ─── 1. Storage ──────────────────────────────────────────────────────────────

ALTER TABLE public.shop_members
  ADD COLUMN IF NOT EXISTS permissions jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.shop_members
  DROP CONSTRAINT IF EXISTS shop_members_permissions_is_object;
ALTER TABLE public.shop_members
  ADD CONSTRAINT shop_members_permissions_is_object
  CHECK (jsonb_typeof(permissions) = 'object');

COMMENT ON COLUMN public.shop_members.permissions IS
  'Per-member permission overrides as {key: boolean}. A missing key means the default for that key (see public.staff_permission_default). Owners always have every permission. Written only through public.set_member_permissions.';

-- ─── 2. The rule ─────────────────────────────────────────────────────────────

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

CREATE OR REPLACE FUNCTION public.staff_permission_default(p_perm text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  -- ON for what staff could already do; OFF for what was owner-only.
  SELECT COALESCE(p_perm IN ('adjust_stock', 'process_returns', 'delete_customers'), false)
$$;

-- p_role is text (callers pass role::text) so the rule works whatever the column's type.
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
    WHEN p_role = 'owner'                                 THEN true
    WHEN NOT (p_perm = ANY (public.staff_permission_keys())) THEN false
    WHEN jsonb_typeof(p_perms -> p_perm) = 'boolean'      THEN (p_perms ->> p_perm)::boolean
    ELSE public.staff_permission_default(p_perm)
  END
$$;

CREATE OR REPLACE FUNCTION public.has_shop_permission(
  p_shop_id uuid,
  p_perm    text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT public.member_can(sm.role::text, sm.permissions, p_perm)
      FROM public.shop_members sm
     WHERE sm.shop_id = p_shop_id
       AND sm.user_id = auth.uid()
  ), false)
$$;

REVOKE ALL ON FUNCTION public.staff_permission_keys()                       FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.staff_permission_default(text)                FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.member_can(text, jsonb, text)                 FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_shop_permission(uuid, text)               FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_permission_keys()                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_permission_default(text)             TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.member_can(text, jsonb, text)              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_shop_permission(uuid, text)            TO authenticated, service_role;

-- ─── 3. Reading and writing permissions ─────────────────────────────────────

-- The caller's own effective permissions for a shop: every key, true or false.
CREATE OR REPLACE FUNCTION public.get_my_permissions(p_shop_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT jsonb_object_agg(k, public.member_can(sm.role::text, sm.permissions, k))
      FROM public.shop_members sm
     CROSS JOIN unnest(public.staff_permission_keys()) AS k
     WHERE sm.shop_id = p_shop_id
       AND sm.user_id = auth.uid()
  ), (
    SELECT jsonb_object_agg(k, false) FROM unnest(public.staff_permission_keys()) AS k
  ))
$$;

-- Owner only: the effective permissions of every non-owner member of the shop.
CREATE OR REPLACE FUNCTION public.get_member_permissions(p_shop_id uuid)
RETURNS TABLE (user_id uuid, role public.user_role, permissions jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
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
         (SELECT jsonb_object_agg(k, public.member_can(sm.role::text, sm.permissions, k))
            FROM unnest(public.staff_permission_keys()) AS k)
    FROM public.shop_members sm
   WHERE sm.shop_id = p_shop_id
     AND sm.role <> 'owner';
END;
$$;

-- Owner only: set permissions for one staff member. Unknown keys and non-boolean
-- values are refused. Keys not mentioned keep their current effective value, and
-- the result is stored in full so a later change of a default never silently
-- changes what the owner has chosen.
CREATE OR REPLACE FUNCTION public.set_member_permissions(
  p_shop_id     uuid,
  p_user_id     uuid,
  p_permissions jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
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

  -- Every key, explicit: the member's current effective value, overlaid with the request.
  SELECT jsonb_object_agg(k, COALESCE(p_permissions -> k, to_jsonb(public.member_can(v_target::text, v_current, k))))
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
$$;

REVOKE ALL ON FUNCTION public.get_my_permissions(uuid)                   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_member_permissions(uuid)               FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_member_permissions(uuid, uuid, jsonb)  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_permissions(uuid)                  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_member_permissions(uuid)              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_member_permissions(uuid, uuid, jsonb) TO authenticated, service_role;

-- ─── 4. Patch the existing owner-only RPCs in place ─────────────────────────
-- (signature, ordinal, exact text, replacement, how many times it must occur)

DO $patch$
DECLARE
  r      record;
  v_sig  text := '';
  v_def  text;
  v_cnt  integer;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      -- void sales ----------------------------------------------------------
      ('public.void_sale(uuid,uuid)', 1,
        $f$AND role = 'owner'$f$,
        $t$AND public.member_can(role::text, permissions, 'void_sales')$t$, 1),

      -- delete / archive products -------------------------------------------
      ('public.bulk_delete_products(uuid,uuid[])', 1,
        $f$AND role = 'owner'$f$,
        $t$AND public.member_can(role::text, permissions, 'manage_products')$t$, 1),
      ('public.delete_product_variant(uuid)', 1,
        $f$AND role = 'owner'$f$,
        $t$AND public.member_can(role::text, permissions, 'manage_products')$t$, 1),
      -- manage_product: archive / restore / delete need manage_products, a price
      -- needs manage_prices (two different permissions in one function).
      ('public.manage_product(text,jsonb)', 1,
        $f$AND role = 'owner'$f$,
        $t$AND public.member_can(role::text, permissions, 'manage_products')$t$, 1),
      ('public.manage_product(text,jsonb)', 2,
        $f$v_can_price := v_caller_is_admin OR v_caller_is_owner;$f$,
        $t$v_can_price := v_caller_is_admin OR EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
      AND public.member_can(role::text, permissions, 'manage_prices')
  );$t$, 1),

      -- prices and cost prices ----------------------------------------------
      ('public.update_product_variant(uuid,jsonb)', 1,
        $f$AND role = 'owner'$f$,
        $t$AND public.member_can(role::text, permissions, 'manage_prices')$t$, 1),
      ('public.create_product_variants(jsonb)', 1,
        $f$sm.role = 'owner'$f$,
        $t$public.member_can(sm.role::text, sm.permissions, 'manage_prices')$t$, 2),
      ('public.set_inventory_cost(uuid,uuid,uuid,uuid,numeric)', 1,
        $f$public.is_shop_owner(p_shop_id)$f$,
        $t$public.has_shop_permission(p_shop_id, 'manage_prices')$t$, 1),
      ('public.set_inventory_cost_if_unknown(uuid,uuid,uuid,uuid,numeric)', 1,
        $f$public.is_shop_owner(p_shop_id)$f$,
        $t$public.has_shop_permission(p_shop_id, 'manage_prices')$t$, 1),

      -- purchases and suppliers ---------------------------------------------
      ('public.add_supplier_opening_balance(jsonb)', 1, $f$public.is_shop_owner(v_shop)$f$, $t$public.has_shop_permission(v_shop, 'manage_purchases')$t$, 1),
      ('public.delete_supplier(uuid,uuid)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.get_restock_context(uuid,jsonb)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.get_supplier_product_summary(uuid,uuid)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.get_supplier_summaries(uuid)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.receive_purchase(uuid,uuid,uuid,jsonb)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.record_received_purchase(jsonb,jsonb,uuid)', 1, $f$public.is_shop_owner(v_shop)$f$, $t$public.has_shop_permission(v_shop, 'manage_purchases')$t$, 1),
      ('public.record_supplier_payment(jsonb)', 1, $f$public.is_shop_owner(v_shop)$f$, $t$public.has_shop_permission(v_shop, 'manage_purchases')$t$, 1),
      ('public.save_purchase(jsonb,jsonb)', 1, $f$public.is_shop_owner(v_shop)$f$, $t$public.has_shop_permission(v_shop, 'manage_purchases')$t$, 1),
      ('public.save_restock_workspace(uuid,jsonb)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.save_supplier(jsonb)', 1, $f$public.is_shop_owner(v_shop)$f$, $t$public.has_shop_permission(v_shop, 'manage_purchases')$t$, 1),
      ('public.set_preferred_supplier(uuid,uuid,uuid,uuid)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.set_product_target_stock(uuid,uuid,integer)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.set_purchase_item_cost(uuid,uuid,numeric,text)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.set_purchase_status(uuid,uuid,text)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.set_stock_target(uuid,uuid,uuid,uuid,integer)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.update_purchase_invoice(uuid,uuid,jsonb)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),
      ('public.void_supplier_opening_balance(uuid,uuid,text)', 1, $f$public.is_shop_owner(p_shop_id)$f$, $t$public.has_shop_permission(p_shop_id, 'manage_purchases')$t$, 1),

      -- NEW gate: stock adjustments (damage, loss, found, adjustments) ---------
      ('public.record_inventory_movement(jsonb)', 1,
        $f$RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';$f$,
        $t$RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  IF v_movement_type IN ('ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'DAMAGE', 'LOSS', 'FOUND')
     AND NOT public.has_shop_permission(v_shop_id, 'adjust_stock') THEN
    RAISE EXCEPTION 'You do not have permission to adjust stock' USING ERRCODE = '42501';$t$, 1),

      -- NEW gate: stock transfers ---------------------------------------------
      ('public.transfer_stock(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,timestamp with time zone)', 1,
        $f$RAISE EXCEPTION 'Not authorized for source shop' USING ERRCODE = '42501';$f$,
        $t$RAISE EXCEPTION 'Not authorized for source shop' USING ERRCODE = '42501';
  END IF;

  IF NOT public.has_shop_permission(v_src_shop, 'adjust_stock') THEN
    RAISE EXCEPTION 'You do not have permission to transfer stock' USING ERRCODE = '42501';$t$, 1),

      -- NEW gate: customer returns --------------------------------------------
      ('public.process_customer_return(jsonb)', 1,
        $f$RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';$f$,
        $t$RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  IF NOT public.has_shop_permission(v_shop_id, 'process_returns') THEN
    RAISE EXCEPTION 'You do not have permission to process returns' USING ERRCODE = '42501';$t$, 1),

      -- NEW gate: deleting a customer -------------------------------------------
      ('public.manage_customer(text,jsonb)', 1,
        $f$ELSIF p_op = 'DELETE' THEN$f$,
        $t$ELSIF p_op = 'DELETE' THEN
    IF NOT public.has_shop_permission(v_shop_id, 'delete_customers') THEN
      RAISE EXCEPTION 'You do not have permission to delete customers' USING ERRCODE = '42501';
    END IF;$t$, 1),

      -- NEW gate: product analytics (the reports screens) --------------------
      ('public.get_product_analytics(uuid,timestamp with time zone,timestamp with time zone,integer)', 1,
        $f$AND  sm.user_id = auth.uid()$f$,
        $t$AND  sm.user_id = auth.uid()
            AND  public.member_can(sm.role::text, sm.permissions, 'view_reports')$t$, 1),
      ('public.get_product_size_analytics(uuid,uuid,timestamp with time zone,timestamp with time zone)', 1,
        $f$AND  sm.user_id = auth.uid()$f$,
        $t$AND  sm.user_id = auth.uid()
              AND  public.member_can(sm.role::text, sm.permissions, 'view_reports')$t$, 1)
    ) AS e(sig, ord, f, t, n)
    ORDER BY sig, ord
  LOOP
    IF r.sig IS DISTINCT FROM v_sig THEN
      IF v_sig <> '' THEN EXECUTE v_def; END IF;
      v_sig := r.sig;
      IF to_regprocedure(r.sig) IS NULL THEN
        RAISE EXCEPTION 'Precondition failed: % does not exist (nothing changed)', r.sig;
      END IF;
      v_def := pg_get_functiondef(to_regprocedure(r.sig));
    END IF;

    IF position(r.t IN v_def) > 0 THEN
      CONTINUE;                                   -- already patched (re-run)
    END IF;
    v_cnt := (length(v_def) - length(replace(v_def, r.f, ''))) / length(r.f);
    IF v_cnt <> r.n THEN
      RAISE EXCEPTION 'Precondition failed: % contains % occurrence(s) of the text this migration replaces (expected %): % (nothing changed)',
        r.sig, v_cnt, r.n, left(r.f, 70);
    END IF;
    v_def := replace(v_def, r.f, r.t);
  END LOOP;
  IF v_sig <> '' THEN EXECUTE v_def; END IF;
END
$patch$;

-- ─── 5. Row-level security that was owner-only ───────────────────────────────

ALTER POLICY "owners read suppliers"                 ON public.suppliers
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read supplier products"         ON public.supplier_products
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read supplier payments"         ON public.supplier_payments
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read supplier opening balances" ON public.supplier_opening_balances
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read purchase orders"           ON public.purchase_orders
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read purchase receipts"        ON public.purchase_receipts
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read stock targets"            ON public.stock_targets
  USING (public.has_shop_permission(shop_id, 'manage_purchases'));
ALTER POLICY "owners read po items"                 ON public.po_items
  USING (EXISTS (SELECT 1 FROM public.purchase_orders o
                  WHERE o.id = po_items.po_id
                    AND public.has_shop_permission(o.shop_id, 'manage_purchases')));
ALTER POLICY "owners read purchase receipt items"   ON public.purchase_receipt_items
  USING (EXISTS (SELECT 1 FROM public.purchase_receipts r
                  WHERE r.id = purchase_receipt_items.receipt_id
                    AND public.has_shop_permission(r.shop_id, 'manage_purchases')));
-- Cost prices are visible to whoever may buy stock or set prices.
ALTER POLICY "owners read inventory costs"          ON public.inventory_costs
  USING (public.has_shop_permission(shop_id, 'manage_purchases')
         OR public.has_shop_permission(shop_id, 'manage_prices'));
ALTER POLICY "owners can delete products"           ON public.products
  USING (EXISTS (SELECT 1 FROM public.shop_members sm
                  WHERE sm.shop_id = products.shop_id
                    AND sm.user_id = auth.uid()
                    AND public.member_can(sm.role::text, sm.permissions, 'manage_products')));

COMMIT;
