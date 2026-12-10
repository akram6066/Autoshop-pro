-- ─────────────────────────────────────────────────────────────────────────────
-- 20261203110000_purchasing_hardening.sql
--
-- Remediation of the audit findings F-1, F-2/F-3, F-4, F-7 and the DB side of F-6
-- for 20261203100000_suppliers_purchases_costing.sql. Forward-only, one
-- transaction, no existing data is modified except the backfill of the two new
-- columns (line_total, location_name) on purchase rows.
--
-- MONETARY PRECISION POLICY (the one definition; every function below uses it)
--   * No floating point anywhere: numeric only, parsed from TEXT by _parse_money,
--     which accepts plain decimal digits only (no NaN, Infinity, exponent, sign,
--     whitespace tricks) and REJECTS (never rounds) anything with more decimals
--     than the field supports.
--   * Unit purchase cost ........ up to 4 decimals (numeric(14,4)), <= 1,000,000,000
--   * Item discount, header discount, tax, other charges, payments .. 2 decimals
--   * Item gross  = round(quantity * unit_cost, 2)   (round half away from zero)
--     A POSITIVE unit cost whose gross rounds to 0.00 is REJECTED, so a positive
--     cost can never silently become a zero-cost item.
--   * Item total (line_total) = gross - item discount        (2 decimals, stored)
--   * Purchase subtotal = SUM(line_total)                    (stored lines reconcile)
--   * Grand total = subtotal - discount + tax + other_charges (CHECK-enforced)
--   * Inventory item cost = line_total / quantity, kept at 4 decimals; weighted
--     averages are rounded to 4 decimals (numeric(14,4)). Rounding of the per-unit
--     cost (for example 100.00 / 3 = 33.3333) is the only place value can drift,
--     by less than 0.0001 per unit.
--   * Every money value is <= 999,999,999,999.99 (the numeric(14,2) ceiling) and
--     is checked BEFORE any write, so no raw "numeric field overflow" can occur.
--
-- IDEMPOTENCY: receive_purchase and record_supplier_payment store a server-side
-- md5 fingerprint of the canonical request. Same id + same fingerprint returns the
-- original result; same id + different fingerprint is refused.
-- ─────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  IF to_regclass('public.suppliers') IS NULL OR to_regclass('public.purchase_receipts') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: 20261203100000 has not been applied (nothing changed)';
  END IF;
END $$;

-- ─── Strict parsers ──────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._parse_money(
  p_raw text, p_label text, p_max_dp integer, p_max numeric, p_required boolean DEFAULT false
) RETURNS numeric
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE v_t text := btrim(COALESCE(p_raw, '')); v numeric;
BEGIN
  IF v_t = '' THEN
    IF p_required THEN RAISE EXCEPTION '% is required', p_label; END IF;
    RETURN NULL;
  END IF;
  IF v_t ~ '^-' THEN RAISE EXCEPTION '% cannot be negative', p_label; END IF;
  IF length(v_t) > 40 OR v_t !~ '^[0-9]+(\.[0-9]+)?$' THEN
    RAISE EXCEPTION '% is not a valid number', p_label;
  END IF;
  v := v_t::numeric;
  IF scale(trim_scale(v)) > p_max_dp THEN
    RAISE EXCEPTION '% can have at most % decimal places', p_label, p_max_dp;
  END IF;
  IF v > p_max THEN RAISE EXCEPTION '% is too large (maximum %)', p_label, p_max; END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public._parse_qty(p_raw text, p_label text)
RETURNS integer
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE v_t text := regexp_replace(btrim(COALESCE(p_raw, '')), '\.0+$', '');
BEGIN
  IF v_t !~ '^[0-9]{1,9}$' THEN RAISE EXCEPTION '% must be a whole number of at least 1', p_label; END IF;
  IF v_t::integer < 1 OR v_t::integer > 1000000 THEN
    RAISE EXCEPTION '% must be between 1 and 1,000,000', p_label;
  END IF;
  RETURN v_t::integer;
END $$;

CREATE OR REPLACE FUNCTION public._parse_uuid(p_raw text, p_label text)
RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN p_raw::uuid;
EXCEPTION WHEN invalid_text_representation OR null_value_not_allowed THEN
  RAISE EXCEPTION '% is not valid', p_label;
END $$;

-- ─── Schema: stored line totals, NaN guards, reconciliation ──────────────────
ALTER TABLE public.po_items ALTER COLUMN unit_cost TYPE numeric(14,4);
ALTER TABLE public.po_items ADD COLUMN line_total numeric(14,2) NOT NULL DEFAULT 0;
UPDATE public.po_items SET line_total = round(qty_expected::numeric * unit_cost, 2) - discount;

ALTER TABLE public.po_items
  ADD CONSTRAINT chk_po_items_finite CHECK (
    unit_cost <> 'NaN'::numeric AND discount <> 'NaN'::numeric AND line_total <> 'NaN'::numeric),
  ADD CONSTRAINT chk_po_items_line_total CHECK (
    line_total >= 0 AND line_total = round(qty_expected::numeric * unit_cost, 2) - discount);

ALTER TABLE public.purchase_orders
  ADD COLUMN location_name text,
  ADD CONSTRAINT chk_purchase_orders_finite CHECK (
    subtotal <> 'NaN'::numeric AND discount <> 'NaN'::numeric AND tax <> 'NaN'::numeric
    AND other_charges <> 'NaN'::numeric AND grand_total <> 'NaN'::numeric),
  ADD CONSTRAINT chk_purchase_orders_reconcile CHECK (
    grand_total = subtotal - discount + tax + other_charges);
UPDATE public.purchase_orders po SET location_name = r.name
  FROM public.rooms r WHERE r.id = po.location_id AND po.location_name IS NULL;

ALTER TABLE public.supplier_payments
  ADD COLUMN payload_hash text,
  ADD CONSTRAINT chk_supplier_payments_finite CHECK (amount <> 'NaN'::numeric);
ALTER TABLE public.purchase_receipts
  ADD COLUMN payload_hash text,
  ADD COLUMN result_status text;
ALTER TABLE public.purchase_receipt_items
  ADD CONSTRAINT chk_receipt_items_finite CHECK (unit_cost <> 'NaN'::numeric);
ALTER TABLE public.inventory_costs
  ADD CONSTRAINT chk_inventory_costs_finite CHECK (avg_cost <> 'NaN'::numeric);

-- ─── F-4: a location used by a purchase cannot be deleted ────────────────────
-- Draft / ordered / partial / received purchases block the delete (their stock or
-- intent points at the location). Only CANCELLED purchases may lose the link, and
-- they keep location_name. Skipped when the whole shop is being deleted.
CREATE OR REPLACE FUNCTION public.trg_block_delete_room_with_purchases()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.shops WHERE id = OLD.shop_id)
     AND EXISTS (SELECT 1 FROM public.purchase_orders WHERE location_id = OLD.id AND status <> 'cancelled') THEN
    RAISE EXCEPTION 'This location is used by purchases (open or received), so it cannot be deleted.' USING ERRCODE = '23503';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER trg_block_delete_room_with_purchases
  BEFORE DELETE ON public.rooms FOR EACH ROW
  EXECUTE FUNCTION public.trg_block_delete_room_with_purchases();

-- ─── Cost entry (F-1 validation, F-6 "set only if unknown") ──────────────────
CREATE OR REPLACE FUNCTION public.set_inventory_cost(
  p_shop_id uuid, p_room_id uuid, p_product_id uuid, p_variant_id uuid, p_cost numeric
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_cost numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can set cost prices' USING ERRCODE = '42501';
  END IF;
  IF p_cost IS NOT NULL THEN
    v_cost := public._parse_money(p_cost::text, 'Cost price', 4, 1000000000, true);
  END IF;
  PERFORM 1 FROM public.products WHERE id = p_product_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room_id AND shop_id = p_shop_id) THEN
    RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
  END IF;
  IF p_variant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.product_variants WHERE id = p_variant_id AND product_id = p_product_id) THEN
    RAISE EXCEPTION 'Variant not found';
  END IF;
  PERFORM public._put_inventory_cost(p_shop_id, p_room_id, p_product_id, p_variant_id, v_cost);
END $$;

-- Returns true when the cost was recorded, false when a cost already existed and
-- was KEPT (used where a user types a cost while adding stock to an existing item:
-- an existing average must never be overwritten by accident).
CREATE OR REPLACE FUNCTION public.set_inventory_cost_if_unknown(
  p_shop_id uuid, p_room_id uuid, p_product_id uuid, p_variant_id uuid, p_cost numeric
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_cost numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can set cost prices' USING ERRCODE = '42501';
  END IF;
  v_cost := public._parse_money(p_cost::text, 'Cost price', 4, 1000000000, true);
  PERFORM 1 FROM public.products WHERE id = p_product_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room_id AND shop_id = p_shop_id) THEN
    RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
  END IF;
  IF p_variant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.product_variants WHERE id = p_variant_id AND product_id = p_product_id) THEN
    RAISE EXCEPTION 'Variant not found';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_costs
              WHERE shop_id = p_shop_id AND room_id = p_room_id AND product_id = p_product_id
                AND variant_id IS NOT DISTINCT FROM p_variant_id) THEN
    RETURN false;
  END IF;
  PERFORM public._put_inventory_cost(p_shop_id, p_room_id, p_product_id, p_variant_id, v_cost);
  RETURN true;
END $$;

-- ─── save_purchase ───────────────────────────────────────────────────────────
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
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Add at least one product to the purchase';
  END IF;
  IF jsonb_array_length(p_items) > 200 THEN RAISE EXCEPTION 'Too many items in one purchase (max 200)'; END IF;

  SELECT name, is_active INTO v_sname, v_sactive FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;
  SELECT name INTO v_lname FROM public.rooms WHERE id = v_loc AND shop_id = v_shop;
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose a destination location for this purchase'; END IF;

  -- Same lock order as record_supplier_payment: supplier, then purchase.
  PERFORM 1 FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop FOR UPDATE;

  SELECT status INTO v_cur FROM public.purchase_orders WHERE id = v_id AND shop_id = v_shop FOR UPDATE;
  IF FOUND THEN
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
    v_cost  := public._parse_money(v_it->>'unit_cost', 'Unit cost', 4, 1000000000, true);
    v_idisc := COALESCE(public._parse_money(v_it->>'discount', 'Item discount', 2, c_max), 0);
    v_gross := round(v_qty::numeric * v_cost, 2);
    IF v_gross > c_max THEN RAISE EXCEPTION 'The item total is too large'; END IF;
    IF v_cost > 0 AND v_gross = 0 THEN
      RAISE EXCEPTION 'Unit cost % is too small for a quantity of %: the item total would round to 0.00. Increase the quantity or the cost.', v_cost, v_qty;
    END IF;
    IF v_idisc > v_gross THEN RAISE EXCEPTION 'Item discount cannot be more than the item total'; END IF;
    v_line := v_gross - v_idisc;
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
      'unit_cost', v_cost::text, 'discount', v_idisc::text, 'line_total', v_line::text));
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
      location_id, location_name, notes, subtotal, discount, tax, other_charges, grand_total, created_by)
  VALUES (v_id, v_shop, v_supplier, v_sname, v_status::public.po_status, NULLIF(btrim(p_purchase->>'reference'), ''),
      v_date, v_loc, v_lname, NULLIF(btrim(p_purchase->>'notes'), ''), v_sub, v_disc, v_tax, v_other, v_total, auth.uid())
  ON CONFLICT (id) DO UPDATE SET
      supplier_id = EXCLUDED.supplier_id, supplier_name = EXCLUDED.supplier_name, status = EXCLUDED.status,
      reference = EXCLUDED.reference, purchase_date = EXCLUDED.purchase_date, location_id = EXCLUDED.location_id,
      location_name = EXCLUDED.location_name, notes = EXCLUDED.notes, subtotal = EXCLUDED.subtotal,
      discount = EXCLUDED.discount, tax = EXCLUDED.tax, other_charges = EXCLUDED.other_charges,
      grand_total = EXCLUDED.grand_total, updated_at = now()
  WHERE public.purchase_orders.shop_id = EXCLUDED.shop_id;

  DELETE FROM public.po_items WHERE po_id = v_id;   -- safe: status draft/ordered => nothing received
  INSERT INTO public.po_items (po_id, product_id, variant_id, qty_expected, qty_received, unit_cost, discount, line_total)
  SELECT v_id, (e->>'product_id')::uuid, NULLIF(e->>'variant_id', '')::uuid, (e->>'quantity')::integer, 0,
         (e->>'unit_cost')::numeric, (e->>'discount')::numeric, (e->>'line_total')::numeric
    FROM jsonb_array_elements(v_lines) e;
  RETURN v_id;
END $$;

-- ─── receive_purchase ────────────────────────────────────────────────────────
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

  IF v_po.status NOT IN ('draft', 'ordered', 'partial') THEN
    RAISE EXCEPTION 'This purchase cannot be received (status: %)', v_po.status;
  END IF;
  IF v_po.location_id IS NULL THEN RAISE EXCEPTION 'This purchase has no destination location'; END IF;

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
    SELECT i.id, i.product_id, i.variant_id, i.line_total, i.qty_expected, (e->>'quantity')::integer AS qty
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
    v_eff := v_line.line_total / v_line.qty_expected;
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
  RETURN v_status::text;
END $$;

-- ─── record_supplier_payment ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_supplier_payment(p_payment jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_max      CONSTANT numeric := 999999999999.99;
  v_id       uuid;
  v_shop     uuid;
  v_supplier uuid;
  v_po_id    uuid;
  v_amount   numeric;
  v_method   text;
  v_paid_on  date;
  v_ref      text;
  v_notes    text;
  v_hash     text;
  v_prev     record;
  v_po       record;
  v_paid     numeric;
  v_balance  numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_payment IS NULL OR jsonb_typeof(p_payment) <> 'object' THEN RAISE EXCEPTION 'Invalid payment'; END IF;
  v_shop := public._parse_uuid(p_payment->>'shop_id', 'Shop');
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can record supplier payments' USING ERRCODE = '42501';
  END IF;
  v_id := public._parse_uuid(p_payment->>'id', 'Payment id');
  IF v_id IS NULL THEN RAISE EXCEPTION 'A payment id is required'; END IF;
  v_supplier := public._parse_uuid(p_payment->>'supplier_id', 'Supplier');
  v_po_id    := public._parse_uuid(NULLIF(p_payment->>'purchase_id', ''), 'Purchase');
  v_amount   := public._parse_money(p_payment->>'amount', 'Payment amount', 2, c_max, true);
  IF v_amount <= 0 THEN RAISE EXCEPTION 'Payment amount must be greater than zero'; END IF;
  v_method   := lower(COALESCE(p_payment->>'method', ''));
  IF v_method NOT IN ('cash', 'mpesa', 'bank', 'cheque', 'other') THEN RAISE EXCEPTION 'Choose a payment method'; END IF;
  BEGIN
    v_paid_on := COALESCE(NULLIF(p_payment->>'paid_on', '')::date, current_date);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Payment date is not valid';
  END;
  v_ref   := NULLIF(btrim(p_payment->>'reference'), '');
  v_notes := NULLIF(btrim(p_payment->>'notes'), '');
  IF char_length(v_ref) > 100 THEN RAISE EXCEPTION 'Transaction reference is too long (max 100 characters)'; END IF;
  IF char_length(v_notes) > 1000 THEN RAISE EXCEPTION 'Notes are too long (max 1000 characters)'; END IF;
  -- Fingerprint of what the caller asked for (raw date: omitting it stays stable across days).
  v_hash := md5(concat_ws('|', v_supplier::text, COALESCE(v_po_id::text, ''), v_amount::text, v_method,
                          COALESCE(NULLIF(p_payment->>'paid_on', ''), ''), COALESCE(v_ref, ''), COALESCE(v_notes, '')));

  -- Serialise all payments of one supplier.
  PERFORM 1 FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;

  SELECT shop_id, supplier_id, payload_hash INTO v_prev FROM public.supplier_payments WHERE id = v_id;
  IF FOUND THEN
    IF v_prev.shop_id = v_shop AND v_prev.supplier_id = v_supplier THEN
      IF v_prev.payload_hash IS NULL OR v_prev.payload_hash = v_hash THEN RETURN v_id; END IF;
      RAISE EXCEPTION 'This payment id was already used for a different payment. Reload to see what was recorded.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this payment id is already used.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  IF v_po_id IS NOT NULL THEN
    SELECT id, status, grand_total INTO v_po FROM public.purchase_orders
     WHERE id = v_po_id AND shop_id = v_shop AND supplier_id = v_supplier FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found for this supplier'; END IF;
    IF v_po.status IN ('draft', 'cancelled') THEN RAISE EXCEPTION 'Payments cannot be recorded on a % purchase', v_po.status; END IF;
    SELECT COALESCE(sum(amount), 0) INTO v_paid FROM public.supplier_payments WHERE purchase_id = v_po_id;
    IF v_paid + v_amount > v_po.grand_total THEN
      RAISE EXCEPTION 'Payment is more than what is still owed on this purchase (owed: %)', v_po.grand_total - v_paid;
    END IF;
    SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                      WHERE supplier_id = v_supplier AND shop_id = v_shop AND status IN ('ordered', 'partial', 'received')), 0)
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)
      INTO v_balance;
    IF v_amount > v_balance THEN
      RAISE EXCEPTION 'Payment is more than the total owed to this supplier (owed: %)', GREATEST(v_balance, 0);
    END IF;
  ELSE
    SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                      WHERE supplier_id = v_supplier AND shop_id = v_shop AND status IN ('partial', 'received')), 0)
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)
      INTO v_balance;
    IF v_amount > v_balance THEN
      RAISE EXCEPTION 'Payment is more than the outstanding balance (owed: %)', GREATEST(v_balance, 0);
    END IF;
  END IF;

  INSERT INTO public.supplier_payments (id, shop_id, supplier_id, purchase_id, amount, paid_on, method, reference, notes, created_by, payload_hash)
  VALUES (v_id, v_shop, v_supplier, v_po_id, v_amount, v_paid_on, v_method, v_ref, v_notes, auth.uid(), v_hash);
  RETURN v_id;
END $$;

-- ─── Privileges ──────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public._parse_money(text, text, integer, numeric, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._parse_qty(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._parse_uuid(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.trg_block_delete_room_with_purchases() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_inventory_cost_if_unknown(uuid, uuid, uuid, uuid, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_inventory_cost(uuid, uuid, uuid, uuid, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_purchase(jsonb, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.receive_purchase(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.record_supplier_payment(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public._parse_money(text, text, integer, numeric, boolean), public._parse_qty(text, text), public._parse_uuid(text, text),
  public.set_inventory_cost_if_unknown(uuid, uuid, uuid, uuid, numeric),
  public.set_inventory_cost(uuid, uuid, uuid, uuid, numeric),
  public.save_purchase(jsonb, jsonb), public.receive_purchase(uuid, uuid, uuid, jsonb),
  public.record_supplier_payment(jsonb)
  TO authenticated, service_role;

COMMIT;
