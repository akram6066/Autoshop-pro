-- ─────────────────────────────────────────────────────────────────────────────
-- 20261203120000_restock_workflow.sql
--
-- Smart restocking on top of the purchasing module (20261203100000 / 110000).
-- Forward-only, one transaction, additive: nothing is deleted and no existing
-- row is rewritten. It adds
--   * optional ("not known yet") purchase-line cost, stored as NULL, never 0
--   * purchases without a supplier (drafts only) and per-supplier invoice fields
--   * supplier_products: which suppliers sell a product, last cost, preferred flag
--   * products.target_stock (optional) for suggested restock quantities
--   * audit events (reusing the existing audit_logs table)
--   * RPCs: save_restock_workspace (many supplier groups, one transaction),
--     get_restock_context, set_preferred_supplier, set_product_target_stock,
--     set_purchase_item_cost, set_purchase_invoice
--   * replaces save_purchase / receive_purchase / set_purchase_status /
--     get_supplier_summaries (same signatures, except the summaries gain a column)
--
-- ACCOUNTING (unchanged policy, now explicit): a purchase creates a supplier
-- payable only once goods are received (status partial or received), for the
-- grand total of its PRICED lines. Ordered/draft purchases and purchases with no
-- supplier create none. A line with unknown cost adds nothing to the payable
-- until its cost is entered (set_purchase_item_cost); get_supplier_summaries
-- reports how many such lines exist so the figure is never silently understated.
-- ─────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public._parse_money(text,text,integer,numeric,boolean)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'po_items' AND column_name = 'line_total') THEN
    RAISE EXCEPTION 'Precondition failed: 20261203110000 has not been applied (nothing changed)';
  END IF;
END $$;

-- ─── Optional line cost ──────────────────────────────────────────────────────
ALTER TABLE public.po_items ALTER COLUMN unit_cost DROP NOT NULL;
ALTER TABLE public.po_items ALTER COLUMN unit_cost DROP DEFAULT;   -- an omitted cost must never become 0
ALTER TABLE public.po_items ADD COLUMN cost_source text;
ALTER TABLE public.po_items DROP CONSTRAINT chk_po_items_line_total;
ALTER TABLE public.po_items
  ADD CONSTRAINT chk_po_items_cost_source CHECK (cost_source IS NULL OR cost_source IN ('previous', 'new', 'unknown')),
  ADD CONSTRAINT chk_po_items_unknown_cost CHECK (
    (unit_cost IS NULL AND cost_source IS NOT DISTINCT FROM 'unknown')
    OR (unit_cost IS NOT NULL AND cost_source IS DISTINCT FROM 'unknown')),
  ADD CONSTRAINT chk_po_items_line_total CHECK (
    (unit_cost IS NULL AND line_total = 0 AND discount = 0)
    OR (unit_cost IS NOT NULL AND line_total >= 0
        AND line_total = round(qty_expected::numeric * unit_cost, 2) - discount));
ALTER TABLE public.purchase_receipt_items ALTER COLUMN unit_cost DROP NOT NULL;

-- ─── Invoice fields, batch link ──────────────────────────────────────────────
ALTER TABLE public.purchase_orders
  ADD COLUMN invoice_reference       text CHECK (char_length(invoice_reference) <= 100),
  ADD COLUMN invoice_date            date,
  ADD COLUMN invoice_attachment_path text CHECK (char_length(invoice_attachment_path) <= 300),
  ADD COLUMN batch_id                uuid;        -- links the purchases created from one restock workspace
CREATE INDEX idx_purchase_orders_batch ON public.purchase_orders (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX idx_purchase_orders_location ON public.purchase_orders (location_id) WHERE location_id IS NOT NULL;

-- ─── Optional target stock (suggestions only; NULL = no suggestion) ──────────
ALTER TABLE public.products ADD COLUMN target_stock integer CHECK (target_stock >= 0 AND target_stock <= 1000000);

-- ─── supplier_products ───────────────────────────────────────────────────────
CREATE TABLE public.supplier_products (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id          uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  supplier_id      uuid NOT NULL REFERENCES public.suppliers(id) ON DELETE CASCADE,
  product_id       uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id       uuid REFERENCES public.product_variants(id) ON DELETE CASCADE,
  is_preferred     boolean NOT NULL DEFAULT false,
  last_cost        numeric(14,4) CHECK (last_cost >= 0 AND last_cost <> 'NaN'::numeric),
  last_cost_at     date,
  last_purchase_id uuid REFERENCES public.purchase_orders(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_supplier_products_link ON public.supplier_products
  (supplier_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE UNIQUE INDEX uq_supplier_products_preferred ON public.supplier_products
  (shop_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE is_preferred;
CREATE INDEX idx_supplier_products_product ON public.supplier_products (shop_id, product_id);
ALTER TABLE public.supplier_products ENABLE ROW LEVEL SECURITY;
CREATE POLICY "owners read supplier products" ON public.supplier_products
  FOR SELECT TO authenticated USING (public.is_shop_owner(shop_id));
REVOKE ALL ON public.supplier_products FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.supplier_products TO authenticated;

-- ─── Helpers (not callable by API roles) ─────────────────────────────────────
-- History goes to the existing audit_logs table (who, what, when).
CREATE FUNCTION public._purchase_audit(p_shop uuid, p_event text, p_entity uuid, p_payload jsonb, p_entity_type text DEFAULT 'purchase_orders')
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.audit_logs (shop_id, user_id, event_type, entity_type, entity_id, payload)
  VALUES (p_shop, auth.uid(), p_event, p_entity_type, p_entity, COALESCE(p_payload, '{}'::jsonb));
END $$;

-- Records which supplier sells what and the last cost paid, only for purchases that
-- are confirmed (ordered / partial / received) and have a supplier. Never touches
-- the preferred flag and never lets an older purchase overwrite a newer cost.
CREATE FUNCTION public._touch_supplier_products(p_purchase uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_po record;
BEGIN
  SELECT id, shop_id, supplier_id, status, purchase_date INTO v_po FROM public.purchase_orders WHERE id = p_purchase;
  IF NOT FOUND OR v_po.supplier_id IS NULL OR v_po.status NOT IN ('ordered', 'partial', 'received') THEN RETURN; END IF;

  INSERT INTO public.supplier_products (shop_id, supplier_id, product_id, variant_id)
  SELECT DISTINCT v_po.shop_id, v_po.supplier_id, i.product_id, i.variant_id
    FROM public.po_items i WHERE i.po_id = p_purchase
  ON CONFLICT (supplier_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid)) DO NOTHING;

  UPDATE public.supplier_products sp
     SET last_cost = x.unit_cost, last_cost_at = x.d, last_purchase_id = p_purchase, updated_at = now()
    FROM (SELECT DISTINCT ON (i.product_id, COALESCE(i.variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
                 i.product_id, i.variant_id, i.unit_cost, COALESCE(v_po.purchase_date, current_date) AS d
            FROM public.po_items i
           WHERE i.po_id = p_purchase AND i.unit_cost IS NOT NULL
           ORDER BY i.product_id, COALESCE(i.variant_id, '00000000-0000-0000-0000-000000000000'::uuid), i.id DESC) x
   WHERE sp.supplier_id = v_po.supplier_id AND sp.product_id = x.product_id
     AND sp.variant_id IS NOT DISTINCT FROM x.variant_id
     AND (sp.last_cost_at IS NULL OR x.d >= sp.last_cost_at);
END $$;

CREATE FUNCTION public._do_set_preferred(p_shop uuid, p_product uuid, p_variant uuid, p_supplier uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.products WHERE id = p_product AND shop_id = p_shop FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF p_variant IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.product_variants WHERE id = p_variant AND product_id = p_product) THEN
    RAISE EXCEPTION 'Size does not belong to this product';
  END IF;
  IF p_supplier IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.suppliers WHERE id = p_supplier AND shop_id = p_shop) THEN
    RAISE EXCEPTION 'Supplier not found';
  END IF;
  UPDATE public.supplier_products SET is_preferred = false, updated_at = now()
   WHERE shop_id = p_shop AND product_id = p_product AND variant_id IS NOT DISTINCT FROM p_variant AND is_preferred;
  IF p_supplier IS NOT NULL THEN
    INSERT INTO public.supplier_products (shop_id, supplier_id, product_id, variant_id, is_preferred)
    VALUES (p_shop, p_supplier, p_product, p_variant, true)
    ON CONFLICT (supplier_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
    DO UPDATE SET is_preferred = true, updated_at = now();
  END IF;
  PERFORM public._purchase_audit(p_shop, 'SUPPLIER_PREFERRED_SET', p_product,
    jsonb_build_object('supplier_id', p_supplier, 'variant_id', p_variant), 'products');
END $$;

-- ─── save_purchase (replaces 20261203110000) ───────────────────────────────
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
  v_invref := NULLIF(btrim(p_purchase->>'invoice_reference'), '');
  IF char_length(v_invref) > 100 THEN RAISE EXCEPTION 'Invoice reference is too long (max 100 characters)'; END IF;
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
      invoice_reference, invoice_date, batch_id)
  VALUES (v_id, v_shop, v_supplier, v_sname, v_status::public.po_status, NULLIF(btrim(p_purchase->>'reference'), ''),
      v_date, v_loc, v_lname, NULLIF(btrim(p_purchase->>'notes'), ''), v_sub, v_disc, v_tax, v_other, v_total, auth.uid(),
      v_invref, v_invdate, v_batch)
  ON CONFLICT (id) DO UPDATE SET
      supplier_id = EXCLUDED.supplier_id, supplier_name = EXCLUDED.supplier_name, status = EXCLUDED.status,
      reference = EXCLUDED.reference, purchase_date = EXCLUDED.purchase_date, location_id = EXCLUDED.location_id,
      location_name = EXCLUDED.location_name, notes = EXCLUDED.notes, subtotal = EXCLUDED.subtotal,
      discount = EXCLUDED.discount, tax = EXCLUDED.tax, other_charges = EXCLUDED.other_charges,
      grand_total = EXCLUDED.grand_total, invoice_reference = EXCLUDED.invoice_reference,
      invoice_date = EXCLUDED.invoice_date, batch_id = COALESCE(EXCLUDED.batch_id, public.purchase_orders.batch_id),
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
      'invoice_reference', v_invref, 'grand_total', v_total,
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
  IF v_cur IS NOT NULL AND v_old_inv IS DISTINCT FROM v_invref THEN
    PERFORM public._purchase_audit(v_shop, 'PURCHASE_INVOICE_CHANGED', v_id,
      jsonb_build_object('from_reference', v_old_inv, 'to_reference', v_invref));
  END IF;
  RETURN v_id;
END $$;


-- ─── receive_purchase (replaces 20261203110000) ─────────────────────────────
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


-- ─── set_purchase_status (replaces 20261203100000) ───────────────────────────
-- + a purchase needs a supplier to be confirmed; confirming records the supplier's
-- last cost; every change is audited.
CREATE OR REPLACE FUNCTION public.set_purchase_status(p_shop_id uuid, p_purchase_id uuid, p_status text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_cur public.po_status; v_sup uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  IF p_status NOT IN ('ordered', 'cancelled') THEN RAISE EXCEPTION 'Invalid status'; END IF;
  -- Same lock order as record_supplier_payment: supplier, then purchase.
  SELECT supplier_id INTO v_sup FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id;
  IF v_sup IS NOT NULL THEN
    PERFORM 1 FROM public.suppliers WHERE id = v_sup AND shop_id = p_shop_id FOR UPDATE;
  END IF;
  SELECT status, supplier_id INTO v_cur, v_sup FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF p_status = 'ordered' AND v_cur <> 'draft' THEN RAISE EXCEPTION 'Only a draft can be marked as ordered'; END IF;
  IF p_status = 'ordered' AND v_sup IS NULL THEN
    RAISE EXCEPTION 'Choose a supplier before confirming the purchase';
  END IF;
  IF p_status = 'cancelled' THEN
    IF v_cur NOT IN ('draft', 'ordered') THEN
      RAISE EXCEPTION 'A purchase with received stock cannot be cancelled (status: %)', v_cur;
    END IF;
    IF EXISTS (SELECT 1 FROM public.supplier_payments WHERE purchase_id = p_purchase_id) THEN
      RAISE EXCEPTION 'This purchase has payments recorded and cannot be cancelled';
    END IF;
  END IF;
  UPDATE public.purchase_orders
     SET status = p_status::public.po_status, updated_at = now(),
         cancelled_at = CASE WHEN p_status = 'cancelled' THEN now() ELSE cancelled_at END
   WHERE id = p_purchase_id;
  IF p_status = 'ordered' THEN PERFORM public._touch_supplier_products(p_purchase_id); END IF;
  PERFORM public._purchase_audit(p_shop_id,
    CASE WHEN p_status = 'ordered' THEN 'PURCHASE_CONFIRMED' ELSE 'PURCHASE_CANCELLED' END,
    p_purchase_id, jsonb_build_object('from', v_cur::text, 'to', p_status));
END $$;

-- ─── set_purchase_item_cost: complete a cost that was "not known yet" ────────
-- Only a line whose cost is NULL can be completed (a known cost is changed by
-- editing a draft/ordered purchase). The purchase totals are recomputed from the
-- stored lines. Inventory average cost is NOT re-blended retroactively (that would
-- double-count stock already on hand); it is only set when no average exists yet
-- at the receiving location. The owner can correct an average on the product page.
CREATE FUNCTION public.set_purchase_item_cost(
  p_shop_id uuid, p_po_item_id uuid, p_unit_cost numeric, p_cost_source text DEFAULT 'new'
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_max   CONSTANT numeric := 999999999999.99;
  v_cost  numeric;
  v_item  record;
  v_po    public.purchase_orders%ROWTYPE;
  v_gross numeric;
  v_sub   numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  v_cost := public._parse_money(p_unit_cost::text, 'Unit cost', 4, 1000000000, true);
  IF p_cost_source NOT IN ('previous', 'new') THEN RAISE EXCEPTION 'Cost source is not valid'; END IF;

  SELECT i.po_id INTO v_item FROM public.po_items i JOIN public.purchase_orders o ON o.id = i.po_id
   WHERE i.id = p_po_item_id AND o.shop_id = p_shop_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;

  -- Lock order: supplier, then purchase.
  SELECT supplier_id INTO v_po.supplier_id FROM public.purchase_orders WHERE id = v_item.po_id;
  IF v_po.supplier_id IS NOT NULL THEN
    PERFORM 1 FROM public.suppliers WHERE id = v_po.supplier_id AND shop_id = p_shop_id FOR UPDATE;
  END IF;
  SELECT * INTO v_po FROM public.purchase_orders WHERE id = v_item.po_id AND shop_id = p_shop_id FOR UPDATE;
  IF v_po.status = 'cancelled' THEN RAISE EXCEPTION 'This purchase is cancelled'; END IF;

  SELECT id, product_id, variant_id, qty_expected, qty_received, unit_cost INTO v_item
    FROM public.po_items WHERE id = p_po_item_id FOR UPDATE;
  IF v_item.unit_cost IS NOT NULL THEN
    RAISE EXCEPTION 'This line already has a cost. Edit the purchase while it is a draft or ordered to change it.';
  END IF;
  v_gross := round(v_item.qty_expected::numeric * v_cost, 2);
  IF v_gross > c_max THEN RAISE EXCEPTION 'The item total is too large'; END IF;
  IF v_cost > 0 AND v_gross = 0 THEN
    RAISE EXCEPTION 'Unit cost % is too small for a quantity of %: the item total would round to 0.00.', v_cost, v_item.qty_expected;
  END IF;

  UPDATE public.po_items SET unit_cost = v_cost, cost_source = p_cost_source, line_total = v_gross
   WHERE id = p_po_item_id;
  SELECT COALESCE(sum(line_total), 0) INTO v_sub FROM public.po_items WHERE po_id = v_po.id;
  IF v_sub > c_max OR v_sub - v_po.discount + v_po.tax + v_po.other_charges > c_max THEN
    RAISE EXCEPTION 'The purchase total is too large';
  END IF;
  UPDATE public.purchase_orders
     SET subtotal = v_sub, grand_total = v_sub - v_po.discount + v_po.tax + v_po.other_charges, updated_at = now()
   WHERE id = v_po.id;

  IF v_item.qty_received > 0 AND v_po.location_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.inventory_costs c
        WHERE c.shop_id = p_shop_id AND c.room_id = v_po.location_id AND c.product_id = v_item.product_id
          AND c.variant_id IS NOT DISTINCT FROM v_item.variant_id) THEN
    PERFORM public._put_inventory_cost(p_shop_id, v_po.location_id, v_item.product_id, v_item.variant_id,
                                       round(v_gross / v_item.qty_expected, 4));
  END IF;
  PERFORM public._touch_supplier_products(v_po.id);
  PERFORM public._purchase_audit(p_shop_id, 'PURCHASE_COST_SET', v_po.id,
    jsonb_build_object('po_item_id', p_po_item_id, 'product_id', v_item.product_id, 'variant_id', v_item.variant_id,
                       'unit_cost', v_cost, 'cost_source', p_cost_source, 'received_qty', v_item.qty_received));
END $$;

-- ─── set_purchase_invoice ────────────────────────────────────────────────────
CREATE FUNCTION public.set_purchase_invoice(
  p_shop_id uuid, p_purchase_id uuid, p_reference text, p_invoice_date date, p_attachment_path text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_ref text := NULLIF(btrim(p_reference), ''); v_path text := NULLIF(btrim(p_attachment_path), ''); v_old record;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  IF char_length(v_ref) > 100 THEN RAISE EXCEPTION 'Invoice reference is too long (max 100 characters)'; END IF;
  IF v_path IS NOT NULL AND (char_length(v_path) > 300
       OR left(v_path, char_length(p_shop_id::text || '/' || p_purchase_id::text || '/')) <> p_shop_id::text || '/' || p_purchase_id::text || '/'
       OR v_path ~ '\.\.') THEN
    RAISE EXCEPTION 'Invoice attachment path is not valid';
  END IF;
  SELECT status, invoice_reference, invoice_date, invoice_attachment_path INTO v_old
    FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF v_old.status = 'cancelled' THEN RAISE EXCEPTION 'This purchase is cancelled'; END IF;
  UPDATE public.purchase_orders
     SET invoice_reference = v_ref, invoice_date = p_invoice_date,
         invoice_attachment_path = COALESCE(v_path, invoice_attachment_path), updated_at = now()
   WHERE id = p_purchase_id;
  PERFORM public._purchase_audit(p_shop_id, 'PURCHASE_INVOICE_CHANGED', p_purchase_id,
    jsonb_build_object('from_reference', v_old.invoice_reference, 'to_reference', v_ref,
                       'from_date', v_old.invoice_date, 'to_date', p_invoice_date,
                       'attachment_changed', v_path IS NOT NULL));
END $$;

-- ─── preferred supplier / target stock ───────────────────────────────────────
CREATE FUNCTION public.set_preferred_supplier(p_shop_id uuid, p_product_id uuid, p_variant_id uuid, p_supplier_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage suppliers' USING ERRCODE = '42501'; END IF;
  -- NULL supplier clears the preference. Past purchases are never touched.
  PERFORM public._do_set_preferred(p_shop_id, p_product_id, p_variant_id, p_supplier_id);
END $$;

CREATE FUNCTION public.set_product_target_stock(p_shop_id uuid, p_product_id uuid, p_target integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can set target stock' USING ERRCODE = '42501'; END IF;
  IF p_target IS NOT NULL AND (p_target < 0 OR p_target > 1000000) THEN
    RAISE EXCEPTION 'Target stock must be between 0 and 1,000,000';
  END IF;
  PERFORM 1 FROM public.products WHERE id = p_product_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  UPDATE public.products SET target_stock = p_target, updated_at = now() WHERE id = p_product_id;
  PERFORM public._purchase_audit(p_shop_id, 'PRODUCT_TARGET_STOCK_SET', p_product_id,
    jsonb_build_object('target_stock', p_target), 'products');
END $$;

-- ─── get_restock_context ─────────────────────────────────────────────────────
-- For each requested product/size: last confirmed purchase cost (with date and
-- supplier), the preferred supplier, per-supplier last costs, quantity still
-- outstanding on confirmed purchases (ordered/partial, optionally at one location),
-- quantity sitting in drafts, target stock and the average stock cost. Unknown
-- or foreign products are simply left out (no information about other shops).
CREATE FUNCTION public.get_restock_context(p_shop_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_out   jsonb := '[]'::jsonb;
  v_it    jsonb;
  v_pid   uuid; v_vid uuid; v_lid uuid;
  v_target integer; v_min integer;
  v_last  record; v_pref record;
  v_open  bigint; v_draft bigint; v_avg numeric; v_sups jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can view purchasing data' USING ERRCODE = '42501'; END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN RAISE EXCEPTION 'Invalid items'; END IF;
  IF jsonb_array_length(p_items) > 200 THEN RAISE EXCEPTION 'Too many items (max 200)'; END IF;

  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_pid := public._parse_uuid(v_it->>'product_id', 'Product');
    v_vid := public._parse_uuid(NULLIF(v_it->>'variant_id', ''), 'Size');
    v_lid := public._parse_uuid(NULLIF(v_it->>'location_id', ''), 'Location');
    SELECT target_stock, min_stock INTO v_target, v_min FROM public.products WHERE id = v_pid AND shop_id = p_shop_id;
    IF NOT FOUND THEN CONTINUE; END IF;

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

    SELECT COALESCE(sum(i.qty_expected - i.qty_received) FILTER (WHERE o.status IN ('ordered', 'partial')), 0),
           COALESCE(sum(i.qty_expected - i.qty_received) FILTER (WHERE o.status = 'draft'), 0)
      INTO v_open, v_draft
      FROM public.po_items i JOIN public.purchase_orders o ON o.id = i.po_id
     WHERE o.shop_id = p_shop_id AND i.product_id = v_pid AND i.variant_id IS NOT DISTINCT FROM v_vid
       AND (v_lid IS NULL OR o.location_id = v_lid);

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
      'target_stock', v_target, 'min_stock', v_min,
      'last_cost', v_last.unit_cost, 'last_cost_at', v_last.d, 'last_purchase_id', v_last.purchase_id,
      'last_supplier_id', v_last.supplier_id, 'last_supplier_name', v_last.supplier_name,
      'preferred_supplier_id', v_pref.supplier_id, 'preferred_supplier_name', v_pref.name,
      'outstanding_qty', v_open, 'draft_qty', v_draft, 'avg_cost', v_avg, 'suppliers', v_sups));
  END LOOP;
  RETURN v_out;
END $$;

-- ─── save_restock_workspace ──────────────────────────────────────────────────
-- Saves every supplier group of a restock workspace in ONE transaction: all
-- groups are saved or none. Each group becomes its own purchase (own supplier,
-- invoice, location, payments). p_groups:
--   [{ purchase:{id, supplier_id|null, location_id, status:'draft'|'ordered', purchase_date,
--                invoice_reference, invoice_date, notes, reference, batch_id},
--      items:[{product_id, variant_id, quantity, unit_cost | cost_unknown:true, cost_source}],
--      new_supplier:{id, name, phone, ...} | null, make_preferred:boolean }]
-- Client-generated ids make a retry an update, never a duplicate. Groups are
-- processed in supplier-id order so concurrent workspaces cannot deadlock.
CREATE FUNCTION public.save_restock_workspace(p_shop_id uuid, p_groups jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_g     jsonb;
  v_pur   jsonb;
  v_sid   uuid;
  v_id    uuid;
  v_it    jsonb;
  v_out   jsonb := '[]'::jsonb;
  v_batch uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  IF p_groups IS NULL OR jsonb_typeof(p_groups) <> 'array' OR jsonb_array_length(p_groups) = 0 THEN
    RAISE EXCEPTION 'Add at least one product to restock';
  END IF;
  IF jsonb_array_length(p_groups) > 50 THEN RAISE EXCEPTION 'Too many supplier groups in one save (max 50)'; END IF;
  v_batch := COALESCE(public._parse_uuid(NULLIF(p_groups->0->'purchase'->>'batch_id', ''), 'Batch'), gen_random_uuid());

  FOR v_g IN
    SELECT g FROM jsonb_array_elements(p_groups) AS t(g)
     ORDER BY COALESCE(g->'new_supplier'->>'id', g->'purchase'->>'supplier_id', '')
  LOOP
    IF jsonb_typeof(v_g) IS DISTINCT FROM 'object' OR jsonb_typeof(v_g->'purchase') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid group'; END IF;
    v_pur := (v_g->'purchase') || jsonb_build_object('shop_id', p_shop_id, 'batch_id', v_batch);
    IF jsonb_typeof(v_g->'new_supplier') = 'object' THEN
      v_sid := public.save_supplier((v_g->'new_supplier') || jsonb_build_object('shop_id', p_shop_id));
      v_pur := v_pur || jsonb_build_object('supplier_id', v_sid);
    END IF;
    v_id := public.save_purchase(v_pur, v_g->'items');
    IF lower(COALESCE(v_g->>'make_preferred', 'false')) = 'true' AND NULLIF(v_pur->>'supplier_id', '') IS NOT NULL THEN
      FOR v_it IN SELECT * FROM jsonb_array_elements(v_g->'items') LOOP
        PERFORM public._do_set_preferred(p_shop_id, (v_it->>'product_id')::uuid,
                                         NULLIF(v_it->>'variant_id', '')::uuid, (v_pur->>'supplier_id')::uuid);
      END LOOP;
    END IF;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'purchase_id', v_id, 'supplier_id', NULLIF(v_pur->>'supplier_id', ''), 'status', v_pur->>'status', 'batch_id', v_batch));
  END LOOP;
  RETURN v_out;
END $$;

-- ─── get_supplier_summaries (+ unpriced_lines) ───────────────────────────────
DROP FUNCTION public.get_supplier_summaries(uuid);
CREATE FUNCTION public.get_supplier_summaries(p_shop_id uuid)
RETURNS TABLE (supplier_id uuid, total_purchases numeric, total_payments numeric, outstanding numeric, unpriced_lines integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can view suppliers' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT s.id,
         COALESCE((SELECT sum(o.grand_total) FROM public.purchase_orders o
                    WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received')), 0),
         COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0),
         COALESCE((SELECT sum(o.grand_total) FROM public.purchase_orders o
                    WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received')), 0)
         - COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0),
         COALESCE((SELECT count(*) FROM public.po_items i JOIN public.purchase_orders o ON o.id = i.po_id
                    WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received') AND i.unit_cost IS NULL), 0)::integer
    FROM public.suppliers s WHERE s.shop_id = p_shop_id;
END $$;

-- ─── Privileges ──────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public._purchase_audit(uuid, text, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._touch_supplier_products(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._do_set_preferred(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_purchase(jsonb, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.receive_purchase(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_purchase_status(uuid, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_purchase_item_cost(uuid, uuid, numeric, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_purchase_invoice(uuid, uuid, text, date, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_preferred_supplier(uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_product_target_stock(uuid, uuid, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_restock_context(uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_restock_workspace(uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_supplier_summaries(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.save_purchase(jsonb, jsonb), public.receive_purchase(uuid, uuid, uuid, jsonb),
  public.set_purchase_status(uuid, uuid, text), public.set_purchase_item_cost(uuid, uuid, numeric, text),
  public.set_purchase_invoice(uuid, uuid, text, date, text), public.set_preferred_supplier(uuid, uuid, uuid, uuid),
  public.set_product_target_stock(uuid, uuid, integer), public.get_restock_context(uuid, jsonb),
  public.save_restock_workspace(uuid, jsonb), public.get_supplier_summaries(uuid)
  TO authenticated, service_role;

COMMIT;
