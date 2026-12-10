-- ─────────────────────────────────────────────────────────────────────────────
-- 20261203140000_restock_corrections.sql
--
-- Corrections found by the independent audit. Forward-only, additive, one transaction.
-- It does not edit any earlier migration.
--
--  1. update_purchase_invoice (NEW): patch semantics. A key that is absent PRESERVES
--     the stored value; a key that is present with null CLEARS it. Status-only,
--     reference-only and date-only updates therefore never touch the other fields.
--     It writes ONE PURCHASE_INVOICE_CHANGED event listing only the fields that really
--     changed, and nothing at all when nothing changed. Status changes keep their own
--     trigger event (PURCHASE_INVOICE_STATUS_CHANGED).
--     set_purchase_invoice keeps its 6-argument signature as a thin wrapper
--     (full-replace of reference and date, as before) so existing callers still work.
--  2. save_purchase: an omitted invoice_reference / invoice_date key preserves the
--     stored value (editing a purchase no longer erases them).
--  3. receive_purchase: a DRAFT can no longer be received. Confirm (ordered) first.
--  4. Invoice attachment path: strict allowlist  <shop>/<purchase>/<file name>
--     (no encoded traversal, URLs, backslashes, control characters or extra folders).
--     NO upload or storage bucket exists; this only validates the stored text.
--  5. stock_targets (NEW): reorder targets per shop + location + product + size.
--     get_restock_context now reads the stock at THAT location/size, the target at
--     that level and returns the suggested quantity. Existing products.target_stock
--     values are kept untouched (see the table comment for the migration rules).
--
-- Supplier balance logic is NOT changed here (docs/supplier-payable-recognition.md).
-- ─────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.trg_purchase_invoice_lifecycle()') IS NULL
     OR to_regprocedure('public.get_restock_context(uuid,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261203130000_invoice_lifecycle.sql first';
  END IF;
END $$;

-- ─── stock_targets ───────────────────────────────────────────────────────────
CREATE TABLE public.stock_targets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id     uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  room_id     uuid NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id  uuid REFERENCES public.product_variants(id) ON DELETE CASCADE,
  target_stock integer NOT NULL CONSTRAINT chk_stock_targets_range CHECK (target_stock BETWEEN 0 AND 1000000),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- Two partial indexes (a NULL variant would otherwise never collide).
CREATE UNIQUE INDEX uq_stock_targets_variant ON public.stock_targets (shop_id, room_id, product_id, variant_id) WHERE variant_id IS NOT NULL;
CREATE UNIQUE INDEX uq_stock_targets_product ON public.stock_targets (shop_id, room_id, product_id) WHERE variant_id IS NULL;
CREATE INDEX idx_stock_targets_room ON public.stock_targets (room_id);
CREATE INDEX idx_stock_targets_product ON public.stock_targets (product_id);
COMMENT ON TABLE public.stock_targets IS
  'Reorder target per location and size. Resolution order in get_restock_context: this table; else the legacy products.target_stock ONLY for a size-less product in its own location; else no target (nothing is suggested).';

ALTER TABLE public.stock_targets ENABLE ROW LEVEL SECURITY;
CREATE POLICY "owners read stock targets" ON public.stock_targets FOR SELECT USING (public.is_shop_owner(shop_id));
REVOKE ALL ON public.stock_targets FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.stock_targets TO authenticated;
GRANT ALL ON public.stock_targets TO service_role;

-- Safe migration of the old product-level value: copied ONLY where it is unambiguous, i.e.
-- a size-less product with exactly one stock row (one location). Everything else keeps
-- its value in products.target_stock, reported as legacy_product_target, never lost and
-- never multiplied across locations or sizes.
INSERT INTO public.stock_targets (shop_id, room_id, product_id, variant_id, target_stock)
SELECT p.shop_id, l.room_id, p.id, NULL, p.target_stock
  FROM public.products p
  JOIN public.inventory_levels l ON l.product_id = p.id AND l.shop_id = p.shop_id
 WHERE p.target_stock IS NOT NULL
   AND l.variant_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM public.inventory_levels x WHERE x.product_id = p.id AND x.shop_id = p.shop_id AND x.id <> l.id)
ON CONFLICT DO NOTHING;

-- ─── save_purchase (replaces 20261203130000): omitted invoice keys no longer erase the stored values ───
CREATE OR REPLACE FUNCTION public.save_purchase(p_purchase jsonb, p_items jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_max      CONSTANT numeric := 999999999999.99;
  v_id       uuid;
  v_shop     uuid;
  v_supplier uuid;
  v_loc      uuid;
  v_status   text;
  v_disc     numeric;
  v_tax      numeric;
  v_other    numeric;
  v_date     date;
  v_sname    text;
  v_sactive  boolean;
  v_lname    text;
  v_cur      public.po_status;
  v_it       jsonb;
  v_pid      uuid;
  v_vid      uuid;
  v_qty      integer;
  v_cost     numeric;
  v_idisc    numeric;
  v_gross    numeric;
  v_line     numeric;
  v_lines    jsonb := '[]'::jsonb;
  v_sub      numeric := 0;
  v_total    numeric;
  v_paid     numeric;
  v_balance  numeric;
  v_unknown  boolean;
  v_csrc     text;
  v_batch    uuid;
  v_invref   text;
  v_istatus  text;
  v_has_ref  boolean;
  v_has_date boolean;
  v_invdate  date;
  v_old_sup  uuid;
  v_old_inv  text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_purchase IS NULL OR jsonb_typeof(p_purchase) <> 'object' THEN RAISE EXCEPTION 'Invalid purchase'; END IF;
  v_shop := public._parse_uuid(p_purchase->>'shop_id', 'Shop');
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501';
  END IF;
  v_id       := COALESCE(public._parse_uuid(NULLIF(p_purchase->>'id', ''), 'Purchase id'), gen_random_uuid());
  v_supplier := public._parse_uuid(p_purchase->>'supplier_id', 'Supplier');
  v_loc      := public._parse_uuid(p_purchase->>'location_id', 'Location');
  v_status   := COALESCE(NULLIF(p_purchase->>'status', ''), 'draft');
  v_disc     := COALESCE(public._parse_money(p_purchase->>'discount', 'Discount', 2, c_max), 0);
  v_tax      := COALESCE(public._parse_money(p_purchase->>'tax', 'Tax', 2, c_max), 0);
  v_other    := COALESCE(public._parse_money(p_purchase->>'other_charges', 'Transport / other charges', 2, c_max), 0);
  BEGIN
    v_date := COALESCE(NULLIF(p_purchase->>'purchase_date', '')::date, current_date);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Purchase date is not valid';
  END;
  IF v_status NOT IN ('draft', 'ordered') THEN
    RAISE EXCEPTION 'A purchase can only be saved as draft or ordered';
  END IF;
  IF v_status = 'ordered' AND v_supplier IS NULL THEN
    RAISE EXCEPTION 'Choose a supplier before confirming the purchase. A purchase without a supplier can only be saved as a draft.';
  END IF;
  v_batch  := public._parse_uuid(NULLIF(p_purchase->>'batch_id', ''), 'Batch');
  -- Key presence, not value: an omitted key PRESERVES the stored invoice reference / date, an explicit null clears it.
  v_has_ref  := (p_purchase->'invoice_reference') IS NOT NULL;
  v_has_date := (p_purchase->'invoice_date') IS NOT NULL;
  v_invref := NULLIF(btrim(p_purchase->>'invoice_reference'), '');
  IF char_length(v_invref) > 100 THEN RAISE EXCEPTION 'Invoice reference is too long (max 100 characters)'; END IF;
  v_istatus := NULLIF(upper(btrim(p_purchase->>'invoice_status')), '');
  IF v_istatus IS NOT NULL AND v_istatus NOT IN ('NOT_ISSUED', 'PENDING', 'RECEIVED', 'LOST') THEN
    RAISE EXCEPTION 'Invoice status is not valid (NOT_ISSUED, PENDING, RECEIVED or LOST)';
  END IF;
  BEGIN
    v_invdate := NULLIF(p_purchase->>'invoice_date', '')::date;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Invoice date is not valid';
  END;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Add at least one product to the purchase';
  END IF;
  IF jsonb_array_length(p_items) > 200 THEN RAISE EXCEPTION 'Too many items in one purchase (max 200)'; END IF;

  IF v_supplier IS NULL THEN
    v_sname := 'Unassigned'; v_sactive := true;          -- no payable is ever created for it
  ELSE
    SELECT name, is_active INTO v_sname, v_sactive FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop;
    IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;
  END IF;
  SELECT name INTO v_lname FROM public.rooms WHERE id = v_loc AND shop_id = v_shop;
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose a destination location for this purchase'; END IF;

  -- Same lock order as record_supplier_payment: supplier, then purchase.
  IF v_supplier IS NOT NULL THEN
    PERFORM 1 FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop FOR UPDATE;
  END IF;

  SELECT status INTO v_cur FROM public.purchase_orders WHERE id = v_id AND shop_id = v_shop FOR UPDATE;
  IF FOUND THEN
    SELECT supplier_id, invoice_reference INTO v_old_sup, v_old_inv FROM public.purchase_orders WHERE id = v_id;
    IF v_cur NOT IN ('draft', 'ordered') THEN
      RAISE EXCEPTION 'This purchase can no longer be edited (status: %)', v_cur;
    END IF;
    IF EXISTS (SELECT 1 FROM public.supplier_payments WHERE purchase_id = v_id) THEN
      IF (SELECT supplier_id FROM public.purchase_orders WHERE id = v_id) IS DISTINCT FROM v_supplier THEN
        RAISE EXCEPTION 'This purchase has payments recorded, so its supplier cannot be changed';
      END IF;
      IF v_status = 'draft' THEN
        RAISE EXCEPTION 'This purchase has payments recorded, so it cannot go back to draft';
      END IF;
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM public.purchase_orders WHERE id = v_id) THEN
      RAISE EXCEPTION 'Purchase not found' USING ERRCODE = '42501';
    END IF;
    IF NOT v_sactive THEN RAISE EXCEPTION 'This supplier is inactive. Activate it before creating a purchase.'; END IF;
  END IF;

  -- Validate and total every line BEFORE anything is written.
  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(v_it) <> 'object' THEN RAISE EXCEPTION 'Invalid item'; END IF;
    v_pid   := public._parse_uuid(v_it->>'product_id', 'Product');
    v_vid   := public._parse_uuid(NULLIF(v_it->>'variant_id', ''), 'Size');
    v_qty   := public._parse_qty(v_it->>'quantity', 'Quantity');
    v_unknown := lower(COALESCE(v_it->>'cost_unknown', 'false')) = 'true';
    v_csrc := NULLIF(btrim(COALESCE(v_it->>'cost_source', '')), '');
    IF v_csrc IS NOT NULL AND v_csrc NOT IN ('previous', 'new') THEN RAISE EXCEPTION 'Cost source is not valid'; END IF;
    IF v_unknown THEN
      -- Explicit "cost not known yet": stored as NULL, never as zero.
      IF NULLIF(btrim(COALESCE(v_it->>'unit_cost', '')), '') IS NOT NULL THEN
        RAISE EXCEPTION 'Enter a cost or mark it as not known yet, not both';
      END IF;
      v_idisc := COALESCE(public._parse_money(v_it->>'discount', 'Item discount', 2, c_max), 0);
      IF v_idisc <> 0 THEN RAISE EXCEPTION 'A discount needs a known cost'; END IF;
      v_cost := NULL; v_gross := 0; v_line := 0; v_csrc := 'unknown';
    ELSE
      v_cost  := public._parse_money(v_it->>'unit_cost', 'Unit cost', 4, 1000000000, true);
      v_idisc := COALESCE(public._parse_money(v_it->>'discount', 'Item discount', 2, c_max), 0);
      v_gross := round(v_qty::numeric * v_cost, 2);
      IF v_gross > c_max THEN RAISE EXCEPTION 'The item total is too large'; END IF;
      IF v_cost > 0 AND v_gross = 0 THEN
        RAISE EXCEPTION 'Unit cost % is too small for a quantity of %: the item total would round to 0.00. Increase the quantity or the cost.', v_cost, v_qty;
      END IF;
      IF v_idisc > v_gross THEN RAISE EXCEPTION 'Item discount cannot be more than the item total'; END IF;
      v_line := v_gross - v_idisc;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_pid AND shop_id = v_shop AND NOT COALESCE(is_archived, false)) THEN
      RAISE EXCEPTION 'Product not found or archived';
    END IF;
    IF v_vid IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.product_variants WHERE id = v_vid AND product_id = v_pid) THEN
        RAISE EXCEPTION 'Size does not belong to this product';
      END IF;
    ELSIF EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = v_pid) THEN
      RAISE EXCEPTION 'Choose a size: this product has sizes';
    END IF;
    v_sub := v_sub + v_line;
    IF v_sub > c_max THEN RAISE EXCEPTION 'The purchase subtotal is too large'; END IF;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'product_id', v_pid, 'variant_id', v_vid, 'quantity', v_qty,
      'unit_cost', v_cost::text, 'discount', v_idisc::text, 'line_total', v_line::text, 'cost_source', v_csrc));
  END LOOP;
  IF v_disc > v_sub THEN RAISE EXCEPTION 'Discount cannot be more than the subtotal'; END IF;
  v_total := v_sub - v_disc + v_tax + v_other;
  IF v_total > c_max THEN RAISE EXCEPTION 'The purchase total is too large'; END IF;

  IF v_cur IS NOT NULL THEN
    SELECT COALESCE(sum(amount), 0) INTO v_paid FROM public.supplier_payments WHERE purchase_id = v_id;
    IF v_paid > v_total THEN
      RAISE EXCEPTION 'Payments of % are already recorded on this purchase, so its total cannot be lowered to %', v_paid, v_total;
    END IF;
    SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                      WHERE supplier_id = v_supplier AND shop_id = v_shop AND id <> v_id
                        AND status IN ('ordered', 'partial', 'received')), 0)
           + CASE WHEN v_status = 'ordered' THEN v_total ELSE 0 END
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)
      INTO v_balance;
    IF v_balance < 0 THEN
      RAISE EXCEPTION 'This change would leave the supplier overpaid. Reduce the payments first.';
    END IF;
  END IF;

  INSERT INTO public.purchase_orders (id, shop_id, supplier_id, supplier_name, status, reference, purchase_date,
      location_id, location_name, notes, subtotal, discount, tax, other_charges, grand_total, created_by,
      invoice_reference, invoice_date, batch_id, invoice_status)
  VALUES (v_id, v_shop, v_supplier, v_sname, v_status::public.po_status, NULLIF(btrim(p_purchase->>'reference'), ''),
      v_date, v_loc, v_lname, NULLIF(btrim(p_purchase->>'notes'), ''), v_sub, v_disc, v_tax, v_other, v_total, auth.uid(),
      v_invref, v_invdate, v_batch, COALESCE(v_istatus, 'NOT_ISSUED'))
  ON CONFLICT (id) DO UPDATE SET
      supplier_id = EXCLUDED.supplier_id, supplier_name = EXCLUDED.supplier_name, status = EXCLUDED.status,
      reference = EXCLUDED.reference, purchase_date = EXCLUDED.purchase_date, location_id = EXCLUDED.location_id,
      location_name = EXCLUDED.location_name, notes = EXCLUDED.notes, subtotal = EXCLUDED.subtotal,
      discount = EXCLUDED.discount, tax = EXCLUDED.tax, other_charges = EXCLUDED.other_charges,
      grand_total = EXCLUDED.grand_total,
      invoice_reference = CASE WHEN v_has_ref THEN EXCLUDED.invoice_reference ELSE public.purchase_orders.invoice_reference END,
      invoice_date = CASE WHEN v_has_date THEN EXCLUDED.invoice_date ELSE public.purchase_orders.invoice_date END, invoice_status = COALESCE(v_istatus, public.purchase_orders.invoice_status), batch_id = COALESCE(EXCLUDED.batch_id, public.purchase_orders.batch_id),
      updated_at = now()
  WHERE public.purchase_orders.shop_id = EXCLUDED.shop_id;

  DELETE FROM public.po_items WHERE po_id = v_id;   -- safe: status draft/ordered => nothing received
  INSERT INTO public.po_items (po_id, product_id, variant_id, qty_expected, qty_received, unit_cost, discount, line_total, cost_source)
  SELECT v_id, (e->>'product_id')::uuid, NULLIF(e->>'variant_id', '')::uuid, (e->>'quantity')::integer, 0,
         NULLIF(e->>'unit_cost', '')::numeric, (e->>'discount')::numeric, (e->>'line_total')::numeric,
         NULLIF(e->>'cost_source', '')
    FROM jsonb_array_elements(v_lines) e;

  IF v_status = 'ordered' THEN PERFORM public._touch_supplier_products(v_id); END IF;
  PERFORM public._purchase_audit(v_shop, CASE WHEN v_cur IS NULL THEN 'PURCHASE_CREATED' ELSE 'PURCHASE_UPDATED' END, v_id,
    jsonb_build_object('status', v_status, 'supplier_id', v_supplier, 'location_id', v_loc,
      'invoice_reference', v_invref, 'invoice_status', v_istatus, 'grand_total', v_total,
      'lines', (SELECT jsonb_agg(jsonb_build_object('product_id', e->'product_id', 'variant_id', e->'variant_id',
                  'quantity', e->'quantity', 'unit_cost', e->'unit_cost', 'cost_source', e->'cost_source'))
                  FROM jsonb_array_elements(v_lines) e)));
  IF v_status = 'ordered' AND (v_cur IS NULL OR v_cur = 'draft') THEN
    PERFORM public._purchase_audit(v_shop, 'PURCHASE_CONFIRMED', v_id, jsonb_build_object('supplier_id', v_supplier));
  END IF;
  IF v_cur IS NOT NULL AND v_old_sup IS DISTINCT FROM v_supplier THEN
    PERFORM public._purchase_audit(v_shop, 'PURCHASE_SUPPLIER_CHANGED', v_id,
      jsonb_build_object('from_supplier_id', v_old_sup, 'to_supplier_id', v_supplier));
  END IF;
  IF v_cur IS NOT NULL AND v_has_ref AND v_old_inv IS DISTINCT FROM v_invref THEN
    PERFORM public._purchase_audit(v_shop, 'PURCHASE_INVOICE_CHANGED', v_id,
      jsonb_build_object('from_reference', v_old_inv, 'to_reference', v_invref));
  END IF;
  RETURN v_id;
END $$;

-- ─── receive_purchase (replaces 20261203120000): a draft can no longer be received ───
CREATE OR REPLACE FUNCTION public.receive_purchase(
  p_shop_id uuid, p_purchase_id uuid, p_receipt_id uuid, p_lines jsonb
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_po        public.purchase_orders%ROWTYPE;
  v_line      record;
  v_prev      record;
  v_el        jsonb;
  v_item      uuid;
  v_seen      uuid[] := ARRAY[]::uuid[];
  v_norm      jsonb := '[]'::jsonb;
  v_hash      text;
  v_lvl_qty   integer;
  v_old_cost  numeric;
  v_eff       numeric;
  v_mov       uuid;
  v_left      integer;
  v_status    public.po_status;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can receive purchases' USING ERRCODE = '42501'; END IF;
  IF p_receipt_id IS NULL THEN RAISE EXCEPTION 'A receipt id is required'; END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'Enter the quantity received for at least one item';
  END IF;

  -- Canonical, validated request + its fingerprint.
  FOR v_el IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    IF jsonb_typeof(v_el) <> 'object' THEN RAISE EXCEPTION 'Invalid receipt line'; END IF;
    v_item := public._parse_uuid(v_el->>'item_id', 'Item');
    IF v_item IS NULL THEN RAISE EXCEPTION 'Item is not valid'; END IF;
    IF v_item = ANY (v_seen) THEN RAISE EXCEPTION 'The same item appears twice in this receipt'; END IF;
    v_seen := v_seen || v_item;
    v_norm := v_norm || jsonb_build_array(jsonb_build_object(
      'item_id', v_item, 'quantity', public._parse_qty(v_el->>'quantity', 'Received quantity')));
  END LOOP;
  SELECT md5(p_purchase_id::text || '|' || string_agg((e->>'item_id') || ':' || (e->>'quantity'), ',' ORDER BY e->>'item_id'))
    INTO v_hash FROM jsonb_array_elements(v_norm) e;

  -- The purchase row is the serialisation point for this purchase.
  SELECT * INTO v_po FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;

  SELECT shop_id, purchase_id, payload_hash, result_status INTO v_prev FROM public.purchase_receipts WHERE id = p_receipt_id;
  IF FOUND THEN
    IF v_prev.shop_id = p_shop_id AND v_prev.purchase_id = p_purchase_id THEN
      IF v_prev.payload_hash IS NULL OR v_prev.payload_hash = v_hash THEN
        RETURN COALESCE(v_prev.result_status, v_po.status::text);   -- same request: original result
      END IF;
      RAISE EXCEPTION 'This receipt was already recorded with different quantities. Reload the purchase to see what was received, then enter the remaining quantities.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this receipt id is already used by another purchase.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  IF v_po.status = 'draft' THEN
    RAISE EXCEPTION 'Confirm this purchase (mark it as ordered) before receiving goods';
  END IF;
  IF v_po.status NOT IN ('ordered', 'partial') THEN
    RAISE EXCEPTION 'This purchase cannot be received (status: %)', v_po.status;
  END IF;
  IF v_po.location_id IS NULL THEN RAISE EXCEPTION 'This purchase has no destination location'; END IF;
  IF v_po.supplier_id IS NULL THEN
    RAISE EXCEPTION 'Assign a supplier to this purchase before receiving goods';
  END IF;

  FOR v_line IN
    SELECT i.id, i.qty_expected, i.qty_received, (e->>'quantity')::integer AS qty
      FROM jsonb_array_elements(v_norm) e
      LEFT JOIN public.po_items i ON i.id = (e->>'item_id')::uuid AND i.po_id = p_purchase_id
  LOOP
    IF v_line.id IS NULL THEN RAISE EXCEPTION 'Item does not belong to this purchase'; END IF;
    IF v_line.qty > v_line.qty_expected - v_line.qty_received THEN
      RAISE EXCEPTION 'Cannot receive more than the quantity still expected (expected %, already received %, now %)',
        v_line.qty_expected, v_line.qty_received, v_line.qty;
    END IF;
  END LOOP;

  INSERT INTO public.purchase_receipts (id, shop_id, purchase_id, received_by, payload_hash)
  VALUES (p_receipt_id, p_shop_id, p_purchase_id, auth.uid(), v_hash);

  -- Deterministic lock order (product, variant) so concurrent receipts cannot deadlock.
  FOR v_line IN
    SELECT i.id, i.product_id, i.variant_id, i.line_total, i.qty_expected, (e->>'quantity')::integer AS qty,
           (i.unit_cost IS NULL) AS cost_unknown
      FROM jsonb_array_elements(v_norm) e
      JOIN public.po_items i ON i.id = (e->>'item_id')::uuid AND i.po_id = p_purchase_id
     ORDER BY i.product_id, i.variant_id NULLS FIRST, i.id
  LOOP
    PERFORM 1 FROM public.products WHERE id = v_line.product_id AND shop_id = p_shop_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;

    SELECT l.quantity INTO v_lvl_qty FROM public.inventory_levels l
     WHERE l.shop_id = p_shop_id AND l.room_id = v_po.location_id AND l.product_id = v_line.product_id
       AND l.variant_id IS NOT DISTINCT FROM v_line.variant_id;
    v_lvl_qty := COALESCE(v_lvl_qty, 0);
    SELECT c.avg_cost INTO v_old_cost FROM public.inventory_costs c
     WHERE c.shop_id = p_shop_id AND c.room_id = v_po.location_id AND c.product_id = v_line.product_id
       AND c.variant_id IS NOT DISTINCT FROM v_line.variant_id;

    v_mov := gen_random_uuid();
    PERFORM public.record_inventory_movement(jsonb_build_object(
      'id', v_mov, 'shop_id', p_shop_id, 'product_id', v_line.product_id, 'variant_id', v_line.variant_id,
      'location_id', v_po.location_id, 'movement_type', 'RECEIVE', 'quantity', v_line.qty,
      'reason', left('Purchase ' || COALESCE(v_po.reference, left(v_po.id::text, 8)), 500),
      'reference_id', v_po.id, 'reference_type', 'purchase_order',
      'idempotency_key', 'purchase_receipt:' || p_receipt_id::text || ':' || v_line.id::text));

    -- Item cost comes from the STORED item total, so it reconciles with the purchase.
    -- Unknown cost stays unknown: NULL keeps the old average (never blended as zero).
    v_eff := CASE WHEN v_line.cost_unknown THEN NULL ELSE v_line.line_total / v_line.qty_expected END;
    PERFORM public._put_inventory_cost(p_shop_id, v_po.location_id, v_line.product_id, v_line.variant_id,
      public.blend_average_cost(v_lvl_qty, v_old_cost, v_line.qty, v_eff));

    UPDATE public.po_items SET qty_received = qty_received + v_line.qty WHERE id = v_line.id;
    INSERT INTO public.purchase_receipt_items (receipt_id, po_item_id, quantity, unit_cost, movement_id)
    VALUES (p_receipt_id, v_line.id, v_line.qty, round(v_eff, 4), v_mov);
  END LOOP;

  SELECT count(*) INTO v_left FROM public.po_items WHERE po_id = p_purchase_id AND qty_received < qty_expected;
  v_status := CASE WHEN v_left = 0 THEN 'received' ELSE 'partial' END;
  UPDATE public.purchase_orders
     SET status = v_status, received_by = auth.uid(), received_at = now(), updated_at = now()
   WHERE id = p_purchase_id;
  UPDATE public.purchase_receipts SET result_status = v_status::text WHERE id = p_receipt_id;
  PERFORM public._touch_supplier_products(p_purchase_id);
  PERFORM public._purchase_audit(p_shop_id, 'PURCHASE_RECEIVED', p_purchase_id,
    jsonb_build_object('receipt_id', p_receipt_id, 'status', v_status::text, 'lines', v_norm));
  RETURN v_status::text;
END $$;

-- ─── update_purchase_invoice (NEW, patch semantics) ──────────────────────────
-- p_changes keys: reference, date, attachment_path, status.
--   key absent            -> unchanged
--   key present, null     -> cleared (status cannot be cleared)
-- Returns {"changed": [..field names that really changed..]}.
CREATE FUNCTION public.update_purchase_invoice(p_shop_id uuid, p_purchase_id uuid, p_changes jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old     record;
  v_ref     text;
  v_date    date;
  v_path    text;
  v_status  text;
  v_prefix  text;
  v_key     text;
  v_changed text[] := ARRAY[]::text[];
  v_diff    jsonb := '{}'::jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' THEN RAISE EXCEPTION 'Invalid invoice changes'; END IF;
  FOR v_key IN SELECT jsonb_object_keys(p_changes) LOOP
    IF v_key NOT IN ('reference', 'date', 'attachment_path', 'status') THEN
      RAISE EXCEPTION 'Unknown invoice field: %', left(v_key, 40);
    END IF;
  END LOOP;

  SELECT invoice_reference, invoice_date, invoice_attachment_path, invoice_status, status INTO v_old
    FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF v_old.status = 'cancelled' THEN RAISE EXCEPTION 'This purchase is cancelled'; END IF;

  v_ref := v_old.invoice_reference; v_date := v_old.invoice_date;
  v_path := v_old.invoice_attachment_path; v_status := v_old.invoice_status;

  IF (p_changes->'reference') IS NOT NULL THEN
    IF jsonb_typeof(p_changes->'reference') NOT IN ('string', 'null') THEN RAISE EXCEPTION 'Invoice reference must be text'; END IF;
    v_ref := NULLIF(btrim(p_changes->>'reference'), '');
    IF char_length(v_ref) > 100 THEN RAISE EXCEPTION 'Invoice reference is too long (max 100 characters)'; END IF;
  END IF;
  IF (p_changes->'date') IS NOT NULL THEN
    IF jsonb_typeof(p_changes->'date') NOT IN ('string', 'null') THEN RAISE EXCEPTION 'Invoice date is not valid'; END IF;
    BEGIN
      v_date := NULLIF(btrim(p_changes->>'date'), '')::date;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Invoice date is not valid';
    END;
  END IF;
  IF (p_changes->'attachment_path') IS NOT NULL THEN
    IF jsonb_typeof(p_changes->'attachment_path') NOT IN ('string', 'null') THEN RAISE EXCEPTION 'Invoice attachment path is not valid'; END IF;
    v_path := NULLIF(p_changes->>'attachment_path', '');   -- no btrim: whitespace is not allowed in a path
    IF v_path IS NOT NULL THEN
      v_prefix := lower(p_shop_id::text) || '/' || lower(p_purchase_id::text) || '/';
      -- Allowlist: exactly <shop>/<purchase>/<one file name>. Nothing else is accepted
      -- (no %-encoding, ':' or '//' URLs, backslashes, control characters, further folders, '..').
      IF char_length(v_path) > 400
         OR left(v_path, char_length(v_prefix)) <> v_prefix
         OR substr(v_path, char_length(v_prefix) + 1) !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$'
         OR v_path LIKE '%..%' THEN
        RAISE EXCEPTION 'Invoice attachment path is not valid';
      END IF;
    END IF;
  END IF;
  IF (p_changes->'status') IS NOT NULL THEN
    IF jsonb_typeof(p_changes->'status') <> 'string' THEN RAISE EXCEPTION 'Invoice status cannot be cleared'; END IF;
    v_status := upper(btrim(p_changes->>'status'));
    IF v_status NOT IN ('NOT_ISSUED', 'PENDING', 'RECEIVED', 'LOST') THEN
      RAISE EXCEPTION 'Invoice status is not valid (NOT_ISSUED, PENDING, RECEIVED or LOST)';
    END IF;
  END IF;

  IF v_ref IS DISTINCT FROM v_old.invoice_reference THEN
    v_changed := array_append(v_changed, 'reference'::text);
    v_diff := v_diff || jsonb_build_object('reference', jsonb_build_object('from', v_old.invoice_reference, 'to', v_ref));
  END IF;
  IF v_date IS DISTINCT FROM v_old.invoice_date THEN
    v_changed := array_append(v_changed, 'date'::text);
    v_diff := v_diff || jsonb_build_object('date', jsonb_build_object('from', v_old.invoice_date, 'to', v_date));
  END IF;
  IF v_path IS DISTINCT FROM v_old.invoice_attachment_path THEN
    v_changed := array_append(v_changed, 'attachment_path'::text);
    v_diff := v_diff || jsonb_build_object('attachment_path', jsonb_build_object('from', v_old.invoice_attachment_path, 'to', v_path));
  END IF;
  IF v_status IS DISTINCT FROM v_old.invoice_status THEN v_changed := array_append(v_changed, 'status'::text); END IF;

  IF array_length(v_changed, 1) IS NULL THEN
    RETURN jsonb_build_object('changed', '[]'::jsonb);        -- unchanged request: no write, no audit
  END IF;

  UPDATE public.purchase_orders
     SET invoice_reference = v_ref, invoice_date = v_date, invoice_attachment_path = v_path,
         invoice_status = v_status, updated_at = now()
   WHERE id = p_purchase_id;        -- the trigger validates the transition and audits a status change
  IF v_diff <> '{}'::jsonb THEN
    PERFORM public._purchase_audit(p_shop_id, 'PURCHASE_INVOICE_CHANGED', p_purchase_id,
      jsonb_build_object('changes', v_diff));
  END IF;
  RETURN jsonb_build_object('changed', to_jsonb(v_changed));
END $$;

-- ─── set_purchase_invoice: same 6-argument signature, now a wrapper ──────────
-- Full replace of reference and date (NULL clears them, as before); attachment path and
-- status are only changed when given. New code should call update_purchase_invoice.
CREATE OR REPLACE FUNCTION public.set_purchase_invoice(
  p_shop_id uuid, p_purchase_id uuid, p_reference text, p_invoice_date date,
  p_attachment_path text DEFAULT NULL, p_invoice_status text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_changes jsonb;
BEGIN
  v_changes := jsonb_build_object('reference', to_jsonb(p_reference), 'date', to_jsonb(p_invoice_date));
  IF p_attachment_path IS NOT NULL AND btrim(p_attachment_path) <> '' THEN
    v_changes := v_changes || jsonb_build_object('attachment_path', p_attachment_path);
  END IF;
  IF p_invoice_status IS NOT NULL AND btrim(p_invoice_status) <> '' THEN
    v_changes := v_changes || jsonb_build_object('status', p_invoice_status);
  END IF;
  PERFORM public.update_purchase_invoice(p_shop_id, p_purchase_id, v_changes);
END $$;

-- ─── set_stock_target (NEW) ──────────────────────────────────────────────────
CREATE FUNCTION public.set_stock_target(p_shop_id uuid, p_room_id uuid, p_product_id uuid, p_variant_id uuid, p_target integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_old integer;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can set stock targets' USING ERRCODE = '42501'; END IF;
  IF p_target IS NOT NULL AND (p_target < 0 OR p_target > 1000000) THEN
    RAISE EXCEPTION 'Target stock must be between 0 and 1,000,000';
  END IF;
  PERFORM 1 FROM public.rooms WHERE id = p_room_id AND shop_id = p_shop_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Location not found'; END IF;
  PERFORM 1 FROM public.products WHERE id = p_product_id AND shop_id = p_shop_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF p_variant_id IS NOT NULL THEN
    PERFORM 1 FROM public.product_variants WHERE id = p_variant_id AND product_id = p_product_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Size not found'; END IF;
  END IF;

  SELECT target_stock INTO v_old FROM public.stock_targets
   WHERE shop_id = p_shop_id AND room_id = p_room_id AND product_id = p_product_id AND variant_id IS NOT DISTINCT FROM p_variant_id;

  IF p_target IS NULL THEN
    DELETE FROM public.stock_targets
     WHERE shop_id = p_shop_id AND room_id = p_room_id AND product_id = p_product_id AND variant_id IS NOT DISTINCT FROM p_variant_id;
  ELSIF p_variant_id IS NULL THEN
    INSERT INTO public.stock_targets (shop_id, room_id, product_id, variant_id, target_stock, updated_by)
    VALUES (p_shop_id, p_room_id, p_product_id, NULL, p_target, auth.uid())
    ON CONFLICT (shop_id, room_id, product_id) WHERE variant_id IS NULL
    DO UPDATE SET target_stock = EXCLUDED.target_stock, updated_by = EXCLUDED.updated_by, updated_at = now();
  ELSE
    INSERT INTO public.stock_targets (shop_id, room_id, product_id, variant_id, target_stock, updated_by)
    VALUES (p_shop_id, p_room_id, p_product_id, p_variant_id, p_target, auth.uid())
    ON CONFLICT (shop_id, room_id, product_id, variant_id) WHERE variant_id IS NOT NULL
    DO UPDATE SET target_stock = EXCLUDED.target_stock, updated_by = EXCLUDED.updated_by, updated_at = now();
  END IF;
  IF v_old IS DISTINCT FROM p_target THEN
    PERFORM public._purchase_audit(p_shop_id, 'STOCK_TARGET_SET', p_product_id,
      jsonb_build_object('room_id', p_room_id, 'variant_id', p_variant_id, 'from', v_old, 'to', p_target), 'products');
  END IF;
END $$;

-- ─── get_restock_context (replaces 20261203120000) ───────────────────────────
-- Same arguments. Adds current_qty (the stock at THAT location and size, not the product
-- total), the resolved target and where it came from, the suggested quantity, and the
-- unapplied legacy product-level value. Outstanding = what is still expected on ordered /
-- partial purchases at that location; drafts, cancelled and fully received lines never count.
CREATE OR REPLACE FUNCTION public.get_restock_context(p_shop_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_out   jsonb := '[]'::jsonb;
  v_it    jsonb;
  v_pid   uuid; v_vid uuid; v_lid uuid;
  v_legacy integer; v_min integer; v_proom uuid;
  v_target integer; v_source text; v_cur integer;
  v_last  record; v_pref record;
  v_open  bigint; v_draft bigint; v_avg numeric; v_sups jsonb; v_sugg integer;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can view purchasing data' USING ERRCODE = '42501'; END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN RAISE EXCEPTION 'Invalid items'; END IF;
  IF jsonb_array_length(p_items) > 200 THEN RAISE EXCEPTION 'Too many items (max 200)'; END IF;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_pid := public._parse_uuid(v_it->>'product_id', 'Product');
    v_vid := public._parse_uuid(NULLIF(v_it->>'variant_id', ''), 'Size');
    v_lid := public._parse_uuid(NULLIF(v_it->>'location_id', ''), 'Location');
    SELECT target_stock, min_stock, room_id INTO v_legacy, v_min, v_proom FROM public.products WHERE id = v_pid AND shop_id = p_shop_id;
    IF NOT FOUND THEN CONTINUE; END IF;

    v_cur := NULL; v_target := NULL; v_source := NULL; v_sugg := NULL;
    IF v_lid IS NOT NULL THEN
      SELECT COALESCE(sum(l.quantity), 0)::integer INTO v_cur FROM public.inventory_levels l
       WHERE l.shop_id = p_shop_id AND l.room_id = v_lid AND l.product_id = v_pid AND l.variant_id IS NOT DISTINCT FROM v_vid;
      IF v_vid IS NOT NULL THEN
        SELECT l.min_stock INTO v_min FROM public.inventory_levels l
         WHERE l.shop_id = p_shop_id AND l.room_id = v_lid AND l.product_id = v_pid AND l.variant_id = v_vid;   -- the size's own minimum
      END IF;
      SELECT t.target_stock INTO v_target FROM public.stock_targets t
       WHERE t.shop_id = p_shop_id AND t.room_id = v_lid AND t.product_id = v_pid AND t.variant_id IS NOT DISTINCT FROM v_vid;
      IF FOUND THEN
        v_source := 'location';
      ELSIF v_legacy IS NOT NULL AND v_vid IS NULL AND v_proom = v_lid THEN
        v_target := v_legacy; v_source := 'legacy_product';      -- size-less product, in its own location only
      END IF;
    END IF;

    v_last := NULL;
    SELECT i.unit_cost, COALESCE(o.purchase_date, o.created_at::date) AS d, o.id AS purchase_id, o.supplier_id, o.supplier_name
      INTO v_last
      FROM public.po_items i JOIN public.purchase_orders o ON o.id = i.po_id
     WHERE o.shop_id = p_shop_id AND i.product_id = v_pid AND i.variant_id IS NOT DISTINCT FROM v_vid
       AND i.unit_cost IS NOT NULL AND o.status IN ('ordered', 'partial', 'received')
     ORDER BY COALESCE(o.purchase_date, o.created_at::date) DESC, o.created_at DESC LIMIT 1;

    v_pref := NULL;
    SELECT sp.supplier_id, s.name INTO v_pref
      FROM public.supplier_products sp JOIN public.suppliers s ON s.id = sp.supplier_id
     WHERE sp.shop_id = p_shop_id AND sp.product_id = v_pid AND sp.variant_id IS NOT DISTINCT FROM v_vid AND sp.is_preferred;

    SELECT COALESCE(sum(GREATEST(i.qty_expected - i.qty_received, 0)) FILTER (WHERE o.status IN ('ordered', 'partial')), 0),
           COALESCE(sum(GREATEST(i.qty_expected - i.qty_received, 0)) FILTER (WHERE o.status = 'draft'), 0)
      INTO v_open, v_draft
      FROM public.po_items i JOIN public.purchase_orders o ON o.id = i.po_id
     WHERE o.shop_id = p_shop_id AND i.product_id = v_pid AND i.variant_id IS NOT DISTINCT FROM v_vid
       AND (v_lid IS NULL OR o.location_id = v_lid);

    IF v_target IS NOT NULL AND v_cur IS NOT NULL THEN
      v_sugg := GREATEST(0, v_target - v_cur - v_open)::integer;
    END IF;

    v_avg := NULL;
    IF v_lid IS NOT NULL THEN
      SELECT c.avg_cost INTO v_avg FROM public.inventory_costs c
       WHERE c.shop_id = p_shop_id AND c.room_id = v_lid AND c.product_id = v_pid AND c.variant_id IS NOT DISTINCT FROM v_vid;
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object('supplier_id', sp.supplier_id, 'supplier_name', s.name,
             'last_cost', sp.last_cost, 'last_cost_at', sp.last_cost_at, 'is_preferred', sp.is_preferred)
             ORDER BY sp.is_preferred DESC, s.name), '[]'::jsonb)
      INTO v_sups
      FROM public.supplier_products sp JOIN public.suppliers s ON s.id = sp.supplier_id
     WHERE sp.shop_id = p_shop_id AND sp.product_id = v_pid AND sp.variant_id IS NOT DISTINCT FROM v_vid;

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'product_id', v_pid, 'variant_id', v_vid, 'location_id', v_lid,
      'current_qty', v_cur,
      'target_stock', v_target, 'target_source', v_source,
      'legacy_product_target', CASE WHEN v_source IS DISTINCT FROM 'location' AND v_source IS DISTINCT FROM 'legacy_product' THEN v_legacy END,
      'suggested_qty', v_sugg, 'min_stock', v_min,
      'last_cost', v_last.unit_cost, 'last_cost_at', v_last.d, 'last_purchase_id', v_last.purchase_id,
      'last_supplier_id', v_last.supplier_id, 'last_supplier_name', v_last.supplier_name,
      'preferred_supplier_id', v_pref.supplier_id, 'preferred_supplier_name', v_pref.name,
      'outstanding_qty', v_open, 'draft_qty', v_draft, 'avg_cost', v_avg, 'suppliers', v_sups));
  END LOOP;
  RETURN v_out;
END $$;

-- The product-wide setter is superseded by set_stock_target. No screen calls it any more; it only
-- feeds the legacy fallback (a size-less product in its own location). Kept so existing data
-- and callers keep working; do not build on it.
COMMENT ON FUNCTION public.set_product_target_stock(uuid, uuid, integer) IS
  'DEPRECATED: writes the legacy product-wide target. Use set_stock_target (per location and size).';

-- ─── Privileges (new functions; replaced ones keep theirs) ───────────────────
REVOKE ALL ON FUNCTION public.update_purchase_invoice(uuid, uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_stock_target(uuid, uuid, uuid, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_purchase_invoice(uuid, uuid, jsonb), public.set_stock_target(uuid, uuid, uuid, uuid, integer)
  TO authenticated, service_role;

COMMIT;
