-- ─────────────────────────────────────────────────────────────────────────────
-- 20261201120000_atomic_admin_shop_delete.sql
--
-- One atomic RPC for "permanently delete a trashed shop" (admin console).
--
-- PROBLEM (measured on the full migration chain): the admin action issued 12
-- separate DELETEs (one per child table, each its own transaction, 11 of them with
-- errors ignored) and then DELETE FROM shops. The last statement always failed on
-- a shop with ledger history, leaving a HALF-DELETED shop (no products, rooms or
-- members; ledger, returns and audit rows still there; shop row still there).
-- Two independent blockers:
--   1. trg_prevent_inventory_movement_mutation. shops -> inventory_movements is
--      ON DELETE CASCADE; the cascade DELETE is refused ("immutable") unless the
--      transaction-local flag app.allow_movement_mutation = 'on'.
--   2. on_product_change (and on_sale_deleted, on_customer_modified,
--      on_member_modified, on_invite_modified, on_variant_change): AFTER DELETE
--      audit triggers INSERT into audit_logs with the shop's id. Inside a shop
--      cascade the shop row is already gone, so the insert violates
--      audit_logs_shop_id_fkey. (Setting the flag alone does not help.)
-- A third defect: categories has no shop_id (it is owner-scoped), so that call
-- never worked; categories are NOT shop data and are preserved.
--
-- DESIGN
--   * ONE function, one transaction: it either deletes the whole shop or nothing.
--   * service_role only (EXECUTE revoked from PUBLIC/anon/authenticated). The body
--     also requires profiles.is_admin = true for p_admin_id, checked in the
--     database, and that the shop is already in the trash (deleted_at set).
--   * The shop row is locked FOR UPDATE first (not NO KEY UPDATE): concurrent
--     deletes and restores queue behind it, and an INSERT into a child table whose
--     foreign key needs a KEY SHARE lock on the shop waits, then fails on the FK
--     once the shop is gone. The trash precondition is re-checked under the lock.
--   * Children are deleted BEFORE the shop row, so the audit triggers in (2) still
--     see a valid shop; the audit_logs rows they (and history) leave are purged
--     last, then the shop row is deleted. No trigger is modified or disabled.
--   * The ledger bypass (app.allow_movement_mutation) is set with is_local = true
--     around the single inventory_movements DELETE and switched back to 'off'
--     straight after; it never covers any other statement and cannot outlive the
--     transaction. The immutability trigger is untouched everywhere else.
--   * Cross-shop safety: if ANY row owned by another shop references this shop's
--     rooms, products, variants, sales, customers, ... or a transfer involves
--     another shop, the function REFUSES (SQLSTATE 23503) and changes nothing.
--     Deleting this shop's rooms/products would otherwise SET NULL columns on
--     another shop's ledger (the immutability trigger tolerates that), or cascade
--     away the other shop's transfer history.
--   * Retry-safe: a repeat call after success returns {status:'already_deleted'}
--     (matched by the admin_logs row this function writes, whose details carry
--     the shop id; admin_logs.shop_id itself is ON DELETE SET NULL so it cannot
--     be the marker). A call after a failed attempt simply runs again. A shop
--     that never existed is P0002.
--   * profiles.shop_id of every user pointing at the shop is moved to their next
--     live shop (deterministic), or NULL, inside the same transaction.
--
-- PRESERVED (never touched): admin_logs (shop link goes NULL by FK), categories,
-- subscriptions / billing_* / mpesa_payments / trial_eligibility / auth users
-- (user-scoped, not shop-scoped). DELETED: every shop-keyed table, including
-- audit_logs and the ledger (inventory_movements.shop_id is NOT NULL, it cannot
-- outlive its shop).
--
-- Forward-only; atomic. No existing function or trigger is redefined.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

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
  -- ── 1. Authorization (server-side; the app's requireAdmin() is only the first gate)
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
    -- Gone: either we (or the legacy action) already deleted it, or it never existed.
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
    -- another shop's ledger / legacy movements / stock levels pointing at this shop's entities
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
    -- another shop's sales / returns / payments / purchase orders pointing at this shop's entities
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
       AND (cr.customer_id IN (SELECT id FROM public.customers WHERE shop_id = p_shop_id)
         OR cr.sale_id     IN (SELECT id FROM public.sales WHERE shop_id = p_shop_id)
         OR cr.product_id  IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
         OR cr.variant_id  IN (SELECT pv.id FROM public.product_variants pv JOIN public.products pr ON pr.id = pv.product_id WHERE pr.shop_id = p_shop_id)
         OR cr.room_id     IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id))
    UNION ALL
    SELECT cp.shop_id FROM public.customer_payments cp
     WHERE cp.shop_id <> p_shop_id
       AND cp.customer_id IN (SELECT id FROM public.customers WHERE shop_id = p_shop_id)
    UNION ALL
    SELECT po.shop_id FROM public.po_items pi JOIN public.purchase_orders po ON po.id = pi.po_id
     WHERE po.shop_id <> p_shop_id
       AND pi.product_id IN (SELECT id FROM public.products WHERE shop_id = p_shop_id)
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

  -- ── 4. Counts of rows that go away by cascade (reported, not separately deleted)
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

  -- ── 6. Children first, the shop row last (so audit triggers keep a valid shop)
  DELETE FROM public.customer_returns  WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('customer_returns', v_n);

  DELETE FROM public.customer_payments WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('customer_payments', v_n);

  -- only same-shop transfers can remain here (cross-shop ones were refused above)
  DELETE FROM public.stock_transfers   WHERE from_shop_id = p_shop_id OR to_shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('stock_transfers', v_n);

  SELECT count(*) INTO v_n FROM public.transfer_items ti JOIN public.transfers t ON t.id = ti.transfer_id
   WHERE t.source_shop_id = p_shop_id OR t.dest_shop_id = p_shop_id;
  v_counts := v_counts || jsonb_build_object('transfer_items', v_n);
  DELETE FROM public.transfer_items ti USING public.transfers t   -- RESTRICT on products: before products
   WHERE ti.transfer_id = t.id AND (t.source_shop_id = p_shop_id OR t.dest_shop_id = p_shop_id);
  DELETE FROM public.transfers WHERE source_shop_id = p_shop_id OR dest_shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('transfers', v_n);

  DELETE FROM public.inventory_levels  WHERE shop_id = p_shop_id;   -- before rooms: the room guard sees no stock rows
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('inventory_levels', v_n);

  DELETE FROM public.stock_movements   WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('stock_movements', v_n);

  -- The immutable ledger: bypass the trigger for this ONE statement only.
  PERFORM set_config('app.allow_movement_mutation', 'on', true);
  DELETE FROM public.inventory_movements WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('app.allow_movement_mutation', 'off', true);
  v_counts := v_counts || jsonb_build_object('inventory_movements', v_n);

  DELETE FROM public.purchase_orders   WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('purchase_orders', v_n);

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

  -- ── 7. Audit record, same transaction (rolls back with a failed delete; its
  -- details carry the shop id because admin_logs.shop_id is SET NULL by the FK)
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
