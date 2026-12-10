-- ─────────────────────────────────────────────────────────────────────────────
-- 20261206100000_admin_trash_delete_and_soft_delete_hardening.sql
--
-- Fixes Trash / Shop Deletion gaps introduced after 20261201130000:
--   1. Extends public.admin_permanently_delete_shop(uuid, uuid) to cover all 7
--      purchasing / costing / restock tables added in 20261203100000–140000:
--        suppliers, supplier_payments, purchase_receipts, purchase_receipt_items,
--        inventory_costs, supplier_products, stock_targets
--      plus cross-shop checks on purchase_orders.location_id, purchase_orders.supplier_id,
--      and po_items.variant_id. Deletes every child table explicitly BEFORE
--      audit_logs and shops, and records exact counts for all of them.
--   2. Adds public.admin_soft_delete_shop(uuid, uuid) so moving a shop to Trash
--      atomically sets deleted_at/deleted_by, reroutes profiles.shop_id for any
--      member whose active shop was this shop, and writes an admin_logs audit row.
--   3. Indexes admin_logs permanent-delete tombstones so already_deleted lookups
--      never sequential-scan admin_logs.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.admin_permanently_delete_shop(uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: apply 20261201120000_atomic_admin_shop_delete.sql first';
  END IF;
  IF to_regclass('public.suppliers') IS NULL
     OR to_regclass('public.supplier_payments') IS NULL
     OR to_regclass('public.purchase_receipts') IS NULL
     OR to_regclass('public.purchase_receipt_items') IS NULL
     OR to_regclass('public.inventory_costs') IS NULL
     OR to_regclass('public.supplier_products') IS NULL
     OR to_regclass('public.stock_targets') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: purchasing and restock migrations (20261203100000..140000) must be applied first';
  END IF;
END $$;

-- ─── 1. Index permanent-delete tombstones in admin_logs ──────────────────────
CREATE INDEX IF NOT EXISTS idx_admin_logs_permanent_delete_shop
  ON public.admin_logs ((details->>'shop_id'))
  WHERE details->>'action' = 'PERMANENT_DELETE_SHOP';

-- ─── 2. Atomic soft-delete (Move to Trash + reroute profiles.shop_id) ────────
CREATE OR REPLACE FUNCTION public.admin_soft_delete_shop(
  p_shop_id  uuid,
  p_admin_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_admin   boolean;
  v_deleted_at timestamptz;
  v_shop_name  text;
  v_rerouted   bigint;
BEGIN
  IF p_shop_id IS NULL THEN
    RAISE EXCEPTION 'A shop id is required' USING ERRCODE = '22004';
  END IF;

  SELECT COALESCE(is_admin, false) INTO v_is_admin
    FROM public.profiles WHERE id = p_admin_id;
  IF NOT FOUND OR NOT v_is_admin THEN
    RAISE EXCEPTION 'Only a platform admin can move a shop to the trash'
      USING ERRCODE = '42501';
  END IF;

  SELECT deleted_at, name INTO v_deleted_at, v_shop_name
    FROM public.shops WHERE id = p_shop_id
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Shop % was not found.', p_shop_id USING ERRCODE = 'P0002';
  END IF;

  IF v_deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status',    'already_trashed',
      'shop_id',   p_shop_id,
      'shop_name', v_shop_name
    );
  END IF;

  UPDATE public.shops
     SET deleted_at = now(),
         deleted_by = p_admin_id
   WHERE id = p_shop_id;

  -- Reroute active-shop pointers away from the trashed shop immediately
  UPDATE public.profiles pr
     SET shop_id = (
           SELECT sm.shop_id
             FROM public.shop_members sm
             JOIN public.shops s ON s.id = sm.shop_id
            WHERE sm.user_id = pr.id
              AND sm.shop_id <> p_shop_id
              AND s.deleted_at IS NULL
            ORDER BY sm.shop_id
            LIMIT 1)
   WHERE pr.shop_id = p_shop_id;
  GET DIAGNOSTICS v_rerouted = ROW_COUNT;

  INSERT INTO public.admin_logs (category, level, message, details, user_id, shop_id)
  VALUES (
    'shop_management',
    'info',
    left('Admin action: SOFT_DELETE_SHOP on shop ' || p_shop_id::text, 2000),
    jsonb_build_object(
      'action',            'SOFT_DELETE_SHOP',
      'shop_id',           p_shop_id,
      'shop_name',         v_shop_name,
      'profiles_rerouted', v_rerouted
    ),
    p_admin_id,
    p_shop_id
  );

  RETURN jsonb_build_object(
    'status',            'trashed',
    'shop_id',           p_shop_id,
    'shop_name',         v_shop_name,
    'profiles_rerouted', v_rerouted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_soft_delete_shop(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_soft_delete_shop(uuid, uuid) TO service_role;

-- ─── 3. Updated permanent shop delete covering purchasing & restock tables ───
CREATE OR REPLACE FUNCTION public.admin_permanently_delete_shop(
  p_shop_id  uuid,
  p_admin_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_admin   boolean;
  v_deleted_at timestamptz;
  v_shop_name  text;
  v_n          bigint;
  v_counts     jsonb := '{}'::jsonb;
  v_other      uuid[];
  v_other_desc text;
BEGIN
  -- ── 1. Authorization
  IF p_shop_id IS NULL THEN
    RAISE EXCEPTION 'A shop id is required' USING ERRCODE = '22004';
  END IF;

  SELECT COALESCE(is_admin, false) INTO v_is_admin
    FROM public.profiles WHERE id = p_admin_id;
  IF NOT FOUND OR NOT v_is_admin THEN
    RAISE EXCEPTION 'Only a platform admin can permanently delete a shop'
      USING ERRCODE = '42501';
  END IF;

  -- ── 2. Serialize on the shop row
  SELECT deleted_at, name INTO v_deleted_at, v_shop_name
    FROM public.shops WHERE id = p_shop_id
    FOR UPDATE;

  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1 FROM public.admin_logs
       WHERE details->>'action' = 'PERMANENT_DELETE_SHOP'
         AND (details->>'shop_id' = p_shop_id::text OR details->>'shopId' = p_shop_id::text)
    ) THEN
      RETURN jsonb_build_object('status', 'already_deleted', 'shop_id', p_shop_id);
    END IF;
    RAISE EXCEPTION 'Shop % was not found. Refresh the trash list.', p_shop_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_deleted_at IS NULL THEN
    RAISE EXCEPTION 'Shop "%" is not in the trash. Move it to the trash first, then delete it permanently.', v_shop_name
      USING ERRCODE = '55000';
  END IF;

  -- ── 3. Refuse when another shop's data points into this shop (cross-shop guard)
  SELECT array_agg(DISTINCT s) INTO v_other FROM (
    -- shared transfer records (this shop on one side, another shop on the other)
    SELECT CASE WHEN st.from_shop_id = p_shop_id THEN st.to_shop_id ELSE st.from_shop_id END AS s
      FROM public.stock_transfers st
     WHERE (st.from_shop_id = p_shop_id OR st.to_shop_id = p_shop_id) AND st.from_shop_id <> st.to_shop_id
    UNION ALL
    SELECT CASE WHEN t.source_shop_id = p_shop_id THEN t.dest_shop_id ELSE t.source_shop_id END
      FROM public.transfers t
     WHERE (t.source_shop_id = p_shop_id OR t.dest_shop_id = p_shop_id) AND t.source_shop_id <> t.dest_shop_id
    UNION ALL
    -- another shop's transfer rows pointing at this shop's rooms / products / variants
    SELECT x.s FROM (
      SELECT st.from_shop_id AS s FROM public.stock_transfers st
       WHERE NOT (st.from_shop_id = p_shop_id AND st.to_shop_id = p_shop_id)
         AND (st.from_room_id IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
           OR st.to_room_id   IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id))
      UNION ALL
      SELECT st.to_shop_id FROM public.stock_transfers st
       WHERE NOT (st.from_shop_id = p_shop_id AND st.to_shop_id = p_shop_id)
         AND (st.from_room_id IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
           OR st.to_room_id   IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id))
    ) x
    UNION ALL
    SELECT st.from_shop_id FROM public.stock_transfer_items sti
      JOIN public.stock_transfers st ON st.id = sti.transfer_id
     WHERE NOT (st.from_shop_id = p_shop_id AND st.to_shop_id = p_shop_id)
       AND (sti.product_id      IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR sti.dest_product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR sti.variant_id      IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id)
         OR sti.dest_variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    SELECT t.source_shop_id FROM public.transfer_items ti
      JOIN public.transfers t ON t.id = ti.transfer_id
     WHERE NOT (t.source_shop_id = p_shop_id AND t.dest_shop_id = p_shop_id)
       AND (ti.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR ti.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    -- another shop's ledger / legacy movements / stock levels / costs / targets pointing at this shop's entities
    SELECT im.shop_id FROM public.inventory_movements im
     WHERE im.shop_id <> p_shop_id
       AND (im.product_id       IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR im.variant_id       IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id)
         OR im.from_location_id IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
         OR im.to_location_id   IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id))
    UNION ALL
    SELECT sm.shop_id FROM public.stock_movements sm
     WHERE sm.shop_id <> p_shop_id
       AND (sm.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR sm.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    SELECT il.shop_id FROM public.inventory_levels il
     WHERE il.shop_id <> p_shop_id
       AND (il.room_id    IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
         OR il.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR il.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    SELECT ic.shop_id FROM public.inventory_costs ic
     WHERE ic.shop_id <> p_shop_id
       AND (ic.room_id    IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
         OR ic.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR ic.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    SELECT stg.shop_id FROM public.stock_targets stg
     WHERE stg.shop_id <> p_shop_id
       AND (stg.room_id    IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
         OR stg.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR stg.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    -- another shop's sales / returns / payments / products pointing at this shop's entities
    SELECT s.shop_id FROM public.sale_items si JOIN public.sales s ON s.id = si.sale_id
     WHERE s.shop_id <> p_shop_id
       AND (si.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR si.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id)
         OR si.room_id    IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id))
    UNION ALL
    SELECT s.shop_id FROM public.sales s
     WHERE s.shop_id <> p_shop_id
       AND s.customer_id IN (SELECT id FROM public.customers WHERE shop_id = p_shop_id)
    UNION ALL
    SELECT cr.shop_id FROM public.customer_returns cr
     WHERE cr.shop_id <> p_shop_id
       AND (cr.customer_id  IN (SELECT id FROM public.customers WHERE shop_id = p_shop_id)
         OR cr.sale_id      IN (SELECT id FROM public.sales WHERE shop_id = p_shop_id)
         OR cr.sale_item_id IN (SELECT si.id FROM public.sale_items si JOIN public.sales sa ON sa.id = si.sale_id WHERE sa.shop_id = p_shop_id)
         OR cr.product_id   IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR cr.variant_id   IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id)
         OR cr.room_id      IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id))
    UNION ALL
    SELECT pr.shop_id FROM public.products pr
     WHERE pr.shop_id <> p_shop_id
       AND pr.room_id IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
    UNION ALL
    SELECT cp.shop_id FROM public.customer_payments cp
     WHERE cp.shop_id <> p_shop_id
       AND cp.customer_id IN (SELECT id FROM public.customers WHERE shop_id = p_shop_id)
    UNION ALL
    -- another shop's purchasing / supplier records pointing at this shop's entities
    SELECT po.shop_id FROM public.purchase_orders po
     WHERE po.shop_id <> p_shop_id
       AND (po.location_id IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)
         OR po.supplier_id IN (SELECT id FROM public.suppliers WHERE shop_id = p_shop_id))
    UNION ALL
    SELECT po.shop_id FROM public.po_items pi JOIN public.purchase_orders po ON po.id = pi.po_id
     WHERE po.shop_id <> p_shop_id
       AND (pi.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR pi.variant_id IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id))
    UNION ALL
    SELECT prc.shop_id FROM public.purchase_receipts prc
     WHERE prc.shop_id <> p_shop_id
       AND prc.purchase_id IN (SELECT id FROM public.purchase_orders WHERE shop_id = p_shop_id)
    UNION ALL
    SELECT prc.shop_id FROM public.purchase_receipt_items pri
      JOIN public.purchase_receipts prc ON prc.id = pri.receipt_id
     WHERE prc.shop_id <> p_shop_id
       AND pri.po_item_id IN (SELECT pi.id FROM public.po_items pi JOIN public.purchase_orders po ON po.id = pi.po_id WHERE po.shop_id = p_shop_id)
    UNION ALL
    SELECT sp.shop_id FROM public.supplier_payments sp
     WHERE sp.shop_id <> p_shop_id
       AND (sp.supplier_id IN (SELECT id FROM public.suppliers WHERE shop_id = p_shop_id)
         OR sp.purchase_id IN (SELECT id FROM public.purchase_orders WHERE shop_id = p_shop_id))
    UNION ALL
    SELECT spr.shop_id FROM public.supplier_products spr
     WHERE spr.shop_id <> p_shop_id
       AND (spr.supplier_id      IN (SELECT id FROM public.suppliers WHERE shop_id = p_shop_id)
         OR spr.product_id       IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR spr.variant_id       IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id)
         OR spr.last_purchase_id IN (SELECT id FROM public.purchase_orders WHERE shop_id = p_shop_id))
  ) u
  WHERE s IS NOT NULL AND s <> p_shop_id;

  IF v_other IS NOT NULL THEN
    SELECT string_agg('"' || COALESCE(sh.name, '?') || '" (' || sh.id::text || ')', ', ' ORDER BY sh.name)
      INTO v_other_desc FROM public.shops sh WHERE sh.id = ANY (v_other);
    RAISE EXCEPTION 'Shop "%" cannot be permanently deleted: other shop(s) still hold records that reference it (stock transfers or stock history): %. Nothing was deleted.',
      v_shop_name, COALESCE(v_other_desc, array_to_string(v_other, ', '))
      USING ERRCODE = '23503',
            HINT = 'Resolve or remove those records for the other shop(s) first, then retry.';
  END IF;

  -- ── 4. Counts of rows that go away by cascade from parent deletes below
  SELECT count(*) INTO v_n FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id;
  v_counts := v_counts || jsonb_build_object('product_variants', v_n);
  SELECT count(*) INTO v_n FROM public.sale_items si JOIN public.sales s ON s.id = si.sale_id WHERE s.shop_id = p_shop_id;
  v_counts := v_counts || jsonb_build_object('sale_items', v_n);
  SELECT count(*) INTO v_n FROM public.po_items pi JOIN public.purchase_orders po ON po.id = pi.po_id WHERE po.shop_id = p_shop_id;
  v_counts := v_counts || jsonb_build_object('po_items', v_n);
  SELECT count(*) INTO v_n FROM public.stock_transfer_items sti JOIN public.stock_transfers st ON st.id = sti.transfer_id
   WHERE st.from_shop_id = p_shop_id OR st.to_shop_id = p_shop_id;
  v_counts := v_counts || jsonb_build_object('stock_transfer_items', v_n);

  -- ── 5. Move members' "active shop" pointer to their next live shop (or NULL)
  UPDATE public.profiles pr
     SET shop_id = (
           SELECT sm.shop_id
             FROM public.shop_members sm
             JOIN public.shops s ON s.id = sm.shop_id
            WHERE sm.user_id = pr.id
              AND sm.shop_id <> p_shop_id
              AND s.deleted_at IS NULL
            ORDER BY sm.shop_id
            LIMIT 1)
   WHERE pr.shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('profiles_rerouted', v_n);

  -- ── 6. Children first, the shop row last (so audit & guard triggers stay satisfied)
  DELETE FROM public.customer_returns  WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('customer_returns', v_n);

  DELETE FROM public.customer_payments WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('customer_payments', v_n);

  DELETE FROM public.stock_transfers   WHERE from_shop_id = p_shop_id OR to_shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('stock_transfers', v_n);

  SELECT count(*) INTO v_n FROM public.transfer_items ti JOIN public.transfers t ON t.id = ti.transfer_id
   WHERE t.source_shop_id = p_shop_id OR t.dest_shop_id = p_shop_id;
  v_counts := v_counts || jsonb_build_object('transfer_items', v_n);
  DELETE FROM public.transfer_items ti USING public.transfers t
   WHERE ti.transfer_id = t.id AND (t.source_shop_id = p_shop_id OR t.dest_shop_id = p_shop_id);
  DELETE FROM public.transfers WHERE source_shop_id = p_shop_id OR dest_shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('transfers', v_n);

  DELETE FROM public.inventory_levels  WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('inventory_levels', v_n);

  DELETE FROM public.inventory_costs   WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('inventory_costs', v_n);

  DELETE FROM public.stock_targets     WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('stock_targets', v_n);

  DELETE FROM public.stock_movements   WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('stock_movements', v_n);

  -- The immutable ledger: bypass the trigger for this ONE statement only.
  PERFORM set_config('app.allow_movement_mutation', 'on', true);
  DELETE FROM public.inventory_movements WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('app.allow_movement_mutation', 'off', true);
  v_counts := v_counts || jsonb_build_object('inventory_movements', v_n);

  -- Purchasing & supplier child tables: before purchase_orders, products, and rooms
  -- so trg_block_delete_purchased_product, trg_block_delete_purchased_variant, and
  -- trg_block_delete_room_with_purchases see zero remaining purchase rows.
  DELETE FROM public.purchase_receipt_items pri
   USING public.purchase_receipts prc
   WHERE pri.receipt_id = prc.id AND prc.shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('purchase_receipt_items', v_n);

  DELETE FROM public.purchase_receipts WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('purchase_receipts', v_n);

  DELETE FROM public.supplier_payments WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('supplier_payments', v_n);

  DELETE FROM public.supplier_products WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('supplier_products', v_n);

  DELETE FROM public.purchase_orders   WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('purchase_orders', v_n);

  DELETE FROM public.suppliers         WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('suppliers', v_n);

  DELETE FROM public.sales             WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sales', v_n);

  DELETE FROM public.products          WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('products', v_n);

  DELETE FROM public.customers         WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('customers', v_n);

  DELETE FROM public.rooms             WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('rooms', v_n);

  DELETE FROM public.shop_invites      WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('shop_invites', v_n);

  DELETE FROM public.shop_notifications WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('shop_notifications', v_n);

  DELETE FROM public.sync_queue        WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sync_queue', v_n);

  DELETE FROM public.shop_members      WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('shop_members', v_n);

  -- Includes the rows the delete triggers above just wrote.
  DELETE FROM public.audit_logs        WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('audit_logs', v_n);

  DELETE FROM public.shops WHERE id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'Shop % could not be deleted; nothing was changed.', p_shop_id USING ERRCODE = 'XX000';
  END IF;

  -- ── 7. Audit record, same transaction
  INSERT INTO public.admin_logs (category, level, message, details, user_id)
  VALUES (
    'shop_management', 'info',
    left('Admin action: PERMANENT_DELETE_SHOP on shop ' || p_shop_id::text, 2000),
    jsonb_build_object(
      'action',    'PERMANENT_DELETE_SHOP',
      'shop_id',   p_shop_id,
      'shop_name', v_shop_name,
      'counts',    v_counts
    ),
    p_admin_id
  );

  RETURN jsonb_build_object(
    'status',    'deleted',
    'shop_id',   p_shop_id,
    'shop_name', v_shop_name,
    'counts',    v_counts
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_permanently_delete_shop(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_permanently_delete_shop(uuid, uuid) TO service_role;

COMMIT;
