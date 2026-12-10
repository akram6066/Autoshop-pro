-- ─────────────────────────────────────────────────────────────────────────────
-- 20261203130000_invoice_lifecycle.sql
--
-- Explicit invoice status on a purchase, so "lost" is not the same as "not issued yet".
-- Forward-only, one transaction, additive. The invoice reference stays OPTIONAL.
--
--   NOT_ISSUED  no invoice exists yet (default; the supplier has not issued one)
--   PENDING     an invoice is expected / was requested but has not arrived
--   RECEIVED    the invoice is in hand (a reference is usually, not necessarily, recorded)
--   LOST        an invoice existed and was lost (a reference may still be known)
--
-- Allowed transitions (anything else is refused by trigger):
--   NOT_ISSUED -> PENDING | RECEIVED | LOST
--   PENDING    -> NOT_ISSUED | RECEIVED | LOST
--   RECEIVED   -> LOST
--   LOST       -> PENDING | RECEIVED
-- Entering a reference on a NOT_ISSUED invoice means the invoice exists, so it moves
-- to RECEIVED. NOT_ISSUED cannot carry a reference or attachment (CHECK).
-- Purchases from before this migration keep every column unchanged; only rows that
-- already hold an invoice reference are marked RECEIVED, the rest NOT_ISSUED
-- (the old model could not tell "lost" from "never issued", so none is marked LOST).
-- Every status change is written to audit_logs (PURCHASE_INVOICE_STATUS_CHANGED).
-- ─────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'purchase_orders' AND column_name = 'invoice_reference')
     OR to_regprocedure('public.set_purchase_invoice(uuid,uuid,text,date,text)') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261203120000_restock_workflow.sql first';
  END IF;
END $$;

ALTER TABLE public.purchase_orders
  ADD COLUMN invoice_status text NOT NULL DEFAULT 'NOT_ISSUED'
    CONSTRAINT chk_purchase_invoice_status CHECK (invoice_status IN ('NOT_ISSUED', 'PENDING', 'RECEIVED', 'LOST'));

-- Historical rows that already hold an invoice reference: the invoice evidently exists.
UPDATE public.purchase_orders SET invoice_status = 'RECEIVED' WHERE invoice_reference IS NOT NULL;

ALTER TABLE public.purchase_orders
  ADD CONSTRAINT chk_purchase_invoice_not_issued_empty
    CHECK (invoice_status <> 'NOT_ISSUED' OR (invoice_reference IS NULL AND invoice_attachment_path IS NULL));

-- ─── lifecycle trigger ───────────────────────────────────────────────────────
CREATE FUNCTION public.trg_purchase_invoice_lifecycle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.invoice_status = 'NOT_ISSUED' AND (NEW.invoice_reference IS NOT NULL OR NEW.invoice_attachment_path IS NOT NULL) THEN
      NEW.invoice_status := 'RECEIVED';
    END IF;
    RETURN NEW;
  END IF;

  -- A reference or attachment appearing on a "not issued" invoice means it exists.
  IF NEW.invoice_status = OLD.invoice_status AND NEW.invoice_status = 'NOT_ISSUED'
     AND (NEW.invoice_reference IS NOT NULL OR NEW.invoice_attachment_path IS NOT NULL) THEN
    NEW.invoice_status := 'RECEIVED';
  END IF;

  IF NEW.invoice_status IS DISTINCT FROM OLD.invoice_status THEN
    IF NOT (   (OLD.invoice_status = 'NOT_ISSUED' AND NEW.invoice_status IN ('PENDING', 'RECEIVED', 'LOST'))
            OR (OLD.invoice_status = 'PENDING'    AND NEW.invoice_status IN ('NOT_ISSUED', 'RECEIVED', 'LOST'))
            OR (OLD.invoice_status = 'RECEIVED'   AND NEW.invoice_status = 'LOST')
            OR (OLD.invoice_status = 'LOST'       AND NEW.invoice_status IN ('PENDING', 'RECEIVED'))) THEN
      RAISE EXCEPTION 'An invoice marked % cannot be changed to %', OLD.invoice_status, NEW.invoice_status
        USING ERRCODE = '23514';
    END IF;
    IF NEW.invoice_status = 'NOT_ISSUED' AND (NEW.invoice_reference IS NOT NULL OR NEW.invoice_attachment_path IS NOT NULL) THEN
      RAISE EXCEPTION 'Clear the invoice reference before marking the invoice as not issued' USING ERRCODE = '23514';
    END IF;
    PERFORM public._purchase_audit(NEW.shop_id, 'PURCHASE_INVOICE_STATUS_CHANGED', NEW.id,
      jsonb_build_object('from_status', OLD.invoice_status, 'to_status', NEW.invoice_status,
                         'invoice_reference', NEW.invoice_reference));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_purchase_invoice_lifecycle
  BEFORE INSERT OR UPDATE ON public.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION public.trg_purchase_invoice_lifecycle();

-- save_purchase (replaces the 20261203120000 version): adds invoice_status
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
      grand_total = EXCLUDED.grand_total, invoice_reference = EXCLUDED.invoice_reference,
      invoice_date = EXCLUDED.invoice_date, invoice_status = COALESCE(v_istatus, public.purchase_orders.invoice_status), batch_id = COALESCE(EXCLUDED.batch_id, public.purchase_orders.batch_id),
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
  IF v_cur IS NOT NULL AND v_old_inv IS DISTINCT FROM v_invref THEN
    PERFORM public._purchase_audit(v_shop, 'PURCHASE_INVOICE_CHANGED', v_id,
      jsonb_build_object('from_reference', v_old_inv, 'to_reference', v_invref));
  END IF;
  RETURN v_id;
END $$;

-- ─── set_purchase_invoice (replaces the 5-argument version) ──────────────────
DROP FUNCTION public.set_purchase_invoice(uuid, uuid, text, date, text);
CREATE FUNCTION public.set_purchase_invoice(
  p_shop_id uuid, p_purchase_id uuid, p_reference text, p_invoice_date date,
  p_attachment_path text DEFAULT NULL, p_invoice_status text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ref text := NULLIF(btrim(p_reference), ''); v_path text := NULLIF(btrim(p_attachment_path), '');
  v_status text := NULLIF(upper(btrim(p_invoice_status)), ''); v_old record;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  IF char_length(v_ref) > 100 THEN RAISE EXCEPTION 'Invoice reference is too long (max 100 characters)'; END IF;
  IF v_status IS NOT NULL AND v_status NOT IN ('NOT_ISSUED', 'PENDING', 'RECEIVED', 'LOST') THEN
    RAISE EXCEPTION 'Invoice status is not valid (NOT_ISSUED, PENDING, RECEIVED or LOST)';
  END IF;
  IF v_path IS NOT NULL AND (char_length(v_path) > 300
       OR left(v_path, char_length(p_shop_id::text || '/' || p_purchase_id::text || '/')) <> p_shop_id::text || '/' || p_purchase_id::text || '/'
       OR v_path ~ '\.\.') THEN
    RAISE EXCEPTION 'Invoice attachment path is not valid';
  END IF;
  SELECT status, invoice_reference, invoice_date, invoice_attachment_path, invoice_status INTO v_old
    FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF v_old.status = 'cancelled' THEN RAISE EXCEPTION 'This purchase is cancelled'; END IF;
  UPDATE public.purchase_orders
     SET invoice_reference = v_ref, invoice_date = p_invoice_date,
         invoice_attachment_path = COALESCE(v_path, invoice_attachment_path),
         invoice_status = COALESCE(v_status, invoice_status), updated_at = now()
   WHERE id = p_purchase_id;
  PERFORM public._purchase_audit(p_shop_id, 'PURCHASE_INVOICE_CHANGED', p_purchase_id,
    jsonb_build_object('from_reference', v_old.invoice_reference, 'to_reference', v_ref,
                       'from_date', v_old.invoice_date, 'to_date', p_invoice_date,
                       'attachment_changed', v_path IS NOT NULL));
END $$;

REVOKE ALL ON FUNCTION public.trg_purchase_invoice_lifecycle() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_purchase(jsonb, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_purchase_invoice(uuid, uuid, text, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_purchase(jsonb, jsonb), public.set_purchase_invoice(uuid, uuid, text, date, text, text)
  TO authenticated, service_role;

COMMIT;
