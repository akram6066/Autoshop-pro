-- ─────────────────────────────────────────────────────────────────────────────
-- 20261203100000_suppliers_purchases_costing.sql
--
-- Optional cost price, suppliers, purchases (receiving), supplier payments.
--
-- ADDITIVE: no existing product, price, quantity, SKU, level or movement is
-- modified. products / product_variants / inventory_levels get NO new column
-- (staff can read those; cost is owner-only), so existing code is unaffected.
--
-- COST MODEL: inventory_costs holds one weighted-average cost per
-- (shop, location, product, variant). NO ROW = cost unknown. Unknown is never
-- treated as zero.
-- blend_average_cost rules (the single definition, used by receiving + transfers):
--   incoming cost unknown            -> average unchanged
--   existing stock <= 0              -> average = incoming cost
--   existing cost unknown, stock > 0 -> average = incoming cost (unknown-cost
--                                       stock takes the first known cost)
--   otherwise                        -> (q*c + q'*c') / (q + q'), 4 decimals
-- Item cost used for averaging = (qty*unit_cost - line discount) / qty.
-- Header discount, tax and other charges are NOT spread over item cost.
--
-- SUPPLIER BALANCE = sum(grand_total of purchases in status partial|received)
--                    - sum(all supplier payments).
-- Payment cap: a payment on a purchase may not exceed that purchase's unpaid
-- grand_total; an account payment (no purchase) may not exceed the supplier's
-- positive balance.
--
-- All writes go through SECURITY DEFINER functions, owner-only. Direct writes to
-- every table below are revoked. Rollback: docs/supplier-purchasing-rollback.md
-- ─────────────────────────────────────────────────────────────────────────────
BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.record_inventory_movement(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: record_inventory_movement(jsonb) missing (nothing changed)';
  END IF;
  IF to_regprocedure('public.is_shop_owner(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: is_shop_owner(uuid) missing (nothing changed)';
  END IF;
END $$;

-- ─── Tables ──────────────────────────────────────────────────────────────────
CREATE TABLE public.suppliers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id        uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  contact_person text CHECK (char_length(contact_person) <= 200),
  phone          text CHECK (char_length(phone) <= 50),
  email          text CHECK (char_length(email) <= 200),
  address        text CHECK (char_length(address) <= 500),
  tax_pin        text CHECK (char_length(tax_pin) <= 50),
  notes          text CHECK (char_length(notes) <= 1000),
  is_active      boolean NOT NULL DEFAULT true,
  created_by     uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_suppliers_shop_name ON public.suppliers (shop_id, lower(btrim(name)));
CREATE INDEX idx_suppliers_shop ON public.suppliers (shop_id, is_active);

-- Extend the existing (unused) purchase tables instead of creating duplicates.
ALTER TABLE public.purchase_orders
  ADD COLUMN supplier_id    uuid REFERENCES public.suppliers(id) ON DELETE CASCADE,
  ADD COLUMN reference      text CHECK (char_length(reference) <= 100),
  ADD COLUMN purchase_date  date,
  ADD COLUMN location_id    uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  ADD COLUMN notes          text CHECK (char_length(notes) <= 1000),
  ADD COLUMN subtotal       numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  ADD COLUMN discount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  ADD COLUMN tax            numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax >= 0),
  ADD COLUMN other_charges  numeric(14,2) NOT NULL DEFAULT 0 CHECK (other_charges >= 0),
  ADD COLUMN grand_total    numeric(14,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  ADD COLUMN created_by     uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN updated_at     timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN cancelled_at   timestamptz;
CREATE INDEX idx_purchase_orders_shop_created ON public.purchase_orders (shop_id, created_at DESC);
CREATE INDEX idx_purchase_orders_supplier ON public.purchase_orders (supplier_id);

ALTER TABLE public.po_items
  ADD COLUMN variant_id uuid REFERENCES public.product_variants(id) ON DELETE CASCADE,
  ADD COLUMN discount   numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount >= 0);
ALTER TABLE public.po_items
  ADD CONSTRAINT chk_po_items_received_within_expected CHECK (qty_received >= 0 AND qty_received <= qty_expected);
CREATE INDEX idx_po_items_product ON public.po_items (product_id);

CREATE TABLE public.purchase_receipts (
  id          uuid PRIMARY KEY,              -- client-supplied: the idempotency key
  shop_id     uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  purchase_id uuid NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  received_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_purchase_receipts_purchase ON public.purchase_receipts (purchase_id);

CREATE TABLE public.purchase_receipt_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id  uuid NOT NULL REFERENCES public.purchase_receipts(id) ON DELETE CASCADE,
  po_item_id  uuid NOT NULL REFERENCES public.po_items(id) ON DELETE CASCADE,
  quantity    integer NOT NULL CHECK (quantity > 0),
  unit_cost   numeric(14,4) NOT NULL CHECK (unit_cost >= 0),  -- effective, after line discount
  movement_id uuid,
  UNIQUE (receipt_id, po_item_id)
);

CREATE TABLE public.supplier_payments (
  id          uuid PRIMARY KEY,              -- client-supplied: the idempotency key
  shop_id     uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  supplier_id uuid NOT NULL REFERENCES public.suppliers(id) ON DELETE CASCADE,
  purchase_id uuid REFERENCES public.purchase_orders(id) ON DELETE SET NULL,
  amount      numeric(14,2) NOT NULL CHECK (amount > 0),
  paid_on     date NOT NULL DEFAULT current_date,
  method      text NOT NULL CHECK (method IN ('cash','mpesa','bank','cheque','other')),
  reference   text CHECK (char_length(reference) <= 100),
  notes       text CHECK (char_length(notes) <= 1000),
  created_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_supplier_payments_supplier ON public.supplier_payments (supplier_id, paid_on DESC);
CREATE INDEX idx_supplier_payments_purchase ON public.supplier_payments (purchase_id);

CREATE TABLE public.inventory_costs (
  shop_id    uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  room_id    uuid NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id uuid REFERENCES public.product_variants(id) ON DELETE CASCADE,
  avg_cost   numeric(14,4) NOT NULL CHECK (avg_cost >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_inventory_costs_key ON public.inventory_costs
  (shop_id, room_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX idx_inventory_costs_product ON public.inventory_costs (product_id);

-- ─── RLS: owner-only reads, no direct writes ─────────────────────────────────
ALTER TABLE public.suppliers              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_receipts      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_receipt_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_payments      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_costs        ENABLE ROW LEVEL SECURITY;

CREATE POLICY "owners read suppliers" ON public.suppliers FOR SELECT USING (public.is_shop_owner(shop_id));
CREATE POLICY "owners read purchase receipts" ON public.purchase_receipts FOR SELECT USING (public.is_shop_owner(shop_id));
CREATE POLICY "owners read purchase receipt items" ON public.purchase_receipt_items FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.purchase_receipts r WHERE r.id = receipt_id AND public.is_shop_owner(r.shop_id)));
CREATE POLICY "owners read supplier payments" ON public.supplier_payments FOR SELECT USING (public.is_shop_owner(shop_id));
CREATE POLICY "owners read inventory costs" ON public.inventory_costs FOR SELECT USING (public.is_shop_owner(shop_id));

-- purchase_orders / po_items now carry money: owners only, reads only.
DO $$
DECLARE v_p record;
BEGIN
  FOR v_p IN SELECT policyname, tablename FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('purchase_orders', 'po_items') LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', v_p.policyname, v_p.tablename);
  END LOOP;
END $$;
CREATE POLICY "owners read purchase orders" ON public.purchase_orders FOR SELECT USING (public.is_shop_owner(shop_id));
CREATE POLICY "owners read po items" ON public.po_items FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.purchase_orders o WHERE o.id = po_id AND public.is_shop_owner(o.shop_id)));

REVOKE ALL ON public.suppliers, public.purchase_receipts, public.purchase_receipt_items,
              public.supplier_payments, public.inventory_costs, public.purchase_orders, public.po_items
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.suppliers, public.purchase_receipts, public.purchase_receipt_items,
                public.supplier_payments, public.inventory_costs, public.purchase_orders, public.po_items
  TO authenticated;
GRANT ALL ON public.suppliers, public.purchase_receipts, public.purchase_receipt_items,
             public.supplier_payments, public.inventory_costs, public.purchase_orders, public.po_items
  TO service_role;

-- ─── Cost helpers ────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.blend_average_cost(
  p_old_qty integer, p_old_cost numeric, p_in_qty integer, p_in_cost numeric
) RETURNS numeric
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_in_cost IS NULL OR p_in_qty IS NULL OR p_in_qty <= 0 THEN p_old_cost
    WHEN COALESCE(p_old_qty, 0) <= 0 OR p_old_cost IS NULL THEN round(p_in_cost, 4)
    ELSE round((p_old_qty::numeric * p_old_cost + p_in_qty::numeric * p_in_cost) / (p_old_qty + p_in_qty), 4)
  END;
$$;

CREATE OR REPLACE FUNCTION public._put_inventory_cost(
  p_shop uuid, p_room uuid, p_product uuid, p_variant uuid, p_cost numeric
) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_cost IS NULL THEN
    DELETE FROM public.inventory_costs
     WHERE shop_id = p_shop AND room_id = p_room AND product_id = p_product
       AND variant_id IS NOT DISTINCT FROM p_variant;
    RETURN;
  END IF;
  INSERT INTO public.inventory_costs (shop_id, room_id, product_id, variant_id, avg_cost)
  VALUES (p_shop, p_room, p_product, p_variant, p_cost)
  ON CONFLICT (shop_id, room_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
  DO UPDATE SET avg_cost = EXCLUDED.avg_cost, updated_at = now();
END $$;

-- Transfers move cost with the stock: blend the source location's average into
-- the destination. Source cost unknown -> destination unchanged. (transfer_stock
-- adjusts both levels before it writes the ledger, and TRANSFER_IN carries the
-- destination quantity BEFORE the move in quantity_before.)
CREATE OR REPLACE FUNCTION public.trg_transfer_in_cost()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_src numeric; v_dst numeric;
BEGIN
  IF NEW.from_location_id IS NULL OR NEW.to_location_id IS NULL OR NEW.product_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT avg_cost INTO v_src FROM public.inventory_costs
   WHERE shop_id = NEW.shop_id AND room_id = NEW.from_location_id AND product_id = NEW.product_id
     AND variant_id IS NOT DISTINCT FROM NEW.variant_id;
  IF v_src IS NULL THEN RETURN NEW; END IF;
  SELECT avg_cost INTO v_dst FROM public.inventory_costs
   WHERE shop_id = NEW.shop_id AND room_id = NEW.to_location_id AND product_id = NEW.product_id
     AND variant_id IS NOT DISTINCT FROM NEW.variant_id;
  PERFORM public._put_inventory_cost(NEW.shop_id, NEW.to_location_id, NEW.product_id, NEW.variant_id,
    public.blend_average_cost(COALESCE(NEW.quantity_before, 0), v_dst, NEW.quantity, v_src));
  RETURN NEW;
END $$;
CREATE TRIGGER trg_transfer_in_cost
  AFTER INSERT ON public.inventory_movements
  FOR EACH ROW WHEN (NEW.movement_type = 'TRANSFER_IN')
  EXECUTE FUNCTION public.trg_transfer_in_cost();

-- A product that appears on a purchase cannot be deleted (archive it). Skipped
-- when the shop itself is being deleted (the shop row is already gone then).
CREATE OR REPLACE FUNCTION public.trg_block_delete_purchased_product()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.shops WHERE id = OLD.shop_id)
     AND EXISTS (SELECT 1 FROM public.po_items WHERE product_id = OLD.id) THEN
    RAISE EXCEPTION 'This product is on a purchase, so it cannot be deleted. Archive it instead.' USING ERRCODE = '23503';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER trg_block_delete_purchased_product
  BEFORE DELETE ON public.products FOR EACH ROW
  EXECUTE FUNCTION public.trg_block_delete_purchased_product();

-- A size that appears on a purchase cannot be deleted either: po_items.variant_id
-- cascades, so deleting the size would silently drop purchase lines (and receipt
-- history) and leave the purchase total stale. Skipped when the parent product or
-- shop is already gone (cascade from a product / shop delete).
CREATE OR REPLACE FUNCTION public.trg_block_delete_purchased_variant()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.products p JOIN public.shops s ON s.id = p.shop_id WHERE p.id = OLD.product_id)
     AND EXISTS (SELECT 1 FROM public.po_items WHERE variant_id = OLD.id) THEN
    RAISE EXCEPTION 'This size is on a purchase, so it cannot be deleted.' USING ERRCODE = '23503';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER trg_block_delete_purchased_variant
  BEFORE DELETE ON public.product_variants FOR EACH ROW
  EXECUTE FUNCTION public.trg_block_delete_purchased_variant();

-- ─── set_inventory_cost: opening / corrected cost for one location ───────────
CREATE OR REPLACE FUNCTION public.set_inventory_cost(
  p_shop_id uuid, p_room_id uuid, p_product_id uuid, p_variant_id uuid, p_cost numeric
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can set cost prices' USING ERRCODE = '42501';
  END IF;
  IF p_cost IS NOT NULL AND (p_cost < 0 OR p_cost > 1000000000) THEN
    RAISE EXCEPTION 'Cost price must be between 0 and 1,000,000,000';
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
  PERFORM public._put_inventory_cost(p_shop_id, p_room_id, p_product_id, p_variant_id, p_cost);
END $$;

-- ─── Suppliers ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.save_supplier(p_supplier jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid := COALESCE(NULLIF(p_supplier->>'id','')::uuid, gen_random_uuid());
  v_shop uuid := (p_supplier->>'shop_id')::uuid;
  v_name text := btrim(COALESCE(p_supplier->>'name',''));
  v_active boolean := COALESCE((p_supplier->>'is_active')::boolean, true);
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can manage suppliers' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Supplier name is required'; END IF;
  IF EXISTS (SELECT 1 FROM public.suppliers WHERE id = v_id AND shop_id <> v_shop) THEN
    RAISE EXCEPTION 'Supplier not found' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.suppliers
              WHERE shop_id = v_shop AND lower(btrim(name)) = lower(v_name) AND id <> v_id) THEN
    RAISE EXCEPTION 'A supplier with this name already exists';
  END IF;
  INSERT INTO public.suppliers (id, shop_id, name, contact_person, phone, email, address, tax_pin, notes, is_active, created_by)
  VALUES (v_id, v_shop, v_name,
    NULLIF(btrim(p_supplier->>'contact_person'),''), NULLIF(btrim(p_supplier->>'phone'),''),
    NULLIF(btrim(p_supplier->>'email'),''), NULLIF(btrim(p_supplier->>'address'),''),
    NULLIF(btrim(p_supplier->>'tax_pin'),''), NULLIF(btrim(p_supplier->>'notes'),''), v_active, auth.uid())
  ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name, contact_person = EXCLUDED.contact_person, phone = EXCLUDED.phone,
    email = EXCLUDED.email, address = EXCLUDED.address, tax_pin = EXCLUDED.tax_pin,
    notes = EXCLUDED.notes, is_active = EXCLUDED.is_active, updated_at = now()
  WHERE public.suppliers.shop_id = EXCLUDED.shop_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.delete_supplier(p_shop_id uuid, p_supplier_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can manage suppliers' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.suppliers WHERE id = p_supplier_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_orders WHERE supplier_id = p_supplier_id)
     OR EXISTS (SELECT 1 FROM public.supplier_payments WHERE supplier_id = p_supplier_id) THEN
    RAISE EXCEPTION 'This supplier has purchase history and cannot be deleted. Mark it inactive instead.';
  END IF;
  DELETE FROM public.suppliers WHERE id = p_supplier_id AND shop_id = p_shop_id;
END $$;

-- ─── save_purchase: create / replace a draft or ordered purchase ─────────────
-- p_purchase: {id?, shop_id, supplier_id, reference, purchase_date, location_id,
--              notes, discount, tax, other_charges, status: 'draft'|'ordered'}
-- p_items:    [{product_id, variant_id?, quantity, unit_cost, discount?}]
-- Totals are computed here; client-sent totals are ignored.
CREATE OR REPLACE FUNCTION public.save_purchase(p_purchase jsonb, p_items jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id       uuid := COALESCE(NULLIF(p_purchase->>'id','')::uuid, gen_random_uuid());
  v_shop     uuid := (p_purchase->>'shop_id')::uuid;
  v_supplier uuid := (p_purchase->>'supplier_id')::uuid;
  v_loc      uuid := (p_purchase->>'location_id')::uuid;
  v_status   text := COALESCE(NULLIF(p_purchase->>'status',''), 'draft');
  v_disc     numeric := COALESCE(NULLIF(p_purchase->>'discount','')::numeric, 0);
  v_tax      numeric := COALESCE(NULLIF(p_purchase->>'tax','')::numeric, 0);
  v_other    numeric := COALESCE(NULLIF(p_purchase->>'other_charges','')::numeric, 0);
  v_date     date := COALESCE(NULLIF(p_purchase->>'purchase_date','')::date, current_date);
  v_sname    text;
  v_sactive  boolean;
  v_cur      public.po_status;
  v_it       jsonb;
  v_pid      uuid;
  v_vid      uuid;
  v_qty      integer;
  v_cost     numeric;
  v_idisc    numeric;
  v_sub      numeric := 0;
  v_total    numeric;
  v_paid     numeric;
  v_balance  numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501';
  END IF;
  IF v_status NOT IN ('draft','ordered') THEN
    RAISE EXCEPTION 'A purchase can only be saved as draft or ordered';
  END IF;
  IF v_disc < 0 OR v_tax < 0 OR v_other < 0 THEN RAISE EXCEPTION 'Discount, tax and extra charges cannot be negative'; END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Add at least one product to the purchase';
  END IF;
  IF jsonb_array_length(p_items) > 200 THEN RAISE EXCEPTION 'Too many items in one purchase (max 200)'; END IF;

  SELECT name, is_active INTO v_sname, v_sactive FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = v_loc AND shop_id = v_shop) THEN
    RAISE EXCEPTION 'Choose a destination location for this purchase';
  END IF;

  -- Same lock order as record_supplier_payment: supplier, then purchase.
  PERFORM 1 FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop FOR UPDATE;

  -- Existing purchase: lock it, refuse once stock moved or it is closed.
  SELECT status INTO v_cur FROM public.purchase_orders WHERE id = v_id AND shop_id = v_shop FOR UPDATE;
  IF FOUND THEN
    IF v_cur NOT IN ('draft','ordered') THEN
      RAISE EXCEPTION 'This purchase can no longer be edited (status: %)', v_cur;
    END IF;
    -- Payments already on this purchase pin its supplier and floor its total.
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

  -- Validate and total the lines first (nothing written yet).
  FOR v_it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_pid   := (v_it->>'product_id')::uuid;
    v_vid   := NULLIF(v_it->>'variant_id','')::uuid;
    v_qty   := (v_it->>'quantity')::integer;
    v_cost  := (v_it->>'unit_cost')::numeric;
    v_idisc := COALESCE(NULLIF(v_it->>'discount','')::numeric, 0);
    IF v_qty IS NULL OR v_qty < 1 OR v_qty > 1000000 THEN RAISE EXCEPTION 'Quantity must be a whole number of at least 1'; END IF;
    IF v_cost IS NULL OR v_cost < 0 OR v_cost > 1000000000 THEN RAISE EXCEPTION 'Unit cost must be 0 or more'; END IF;
    IF v_idisc < 0 OR v_idisc > v_qty * v_cost THEN RAISE EXCEPTION 'Item discount cannot be more than the item total'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_pid AND shop_id = v_shop AND NOT COALESCE(is_archived,false)) THEN
      RAISE EXCEPTION 'Product not found or archived';
    END IF;
    IF v_vid IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.product_variants WHERE id = v_vid AND product_id = v_pid) THEN
        RAISE EXCEPTION 'Size does not belong to this product';
      END IF;
    ELSIF EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = v_pid) THEN
      RAISE EXCEPTION 'Choose a size: this product has sizes';
    END IF;
    v_sub := v_sub + (v_qty * v_cost - v_idisc);
  END LOOP;
  IF v_disc > v_sub THEN RAISE EXCEPTION 'Discount cannot be more than the subtotal'; END IF;
  v_total := v_sub - v_disc + v_tax + v_other;

  -- Never let an edit leave a purchase (or its supplier) overpaid.
  IF v_cur IS NOT NULL THEN
    SELECT COALESCE(sum(amount), 0) INTO v_paid FROM public.supplier_payments WHERE purchase_id = v_id;
    IF v_paid > v_total THEN
      RAISE EXCEPTION 'Payments of % are already recorded on this purchase, so its total cannot be lowered to %', v_paid, v_total;
    END IF;
    SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                      WHERE supplier_id = v_supplier AND shop_id = v_shop AND id <> v_id
                        AND status IN ('ordered','partial','received')), 0)
           + CASE WHEN v_status = 'ordered' THEN v_total ELSE 0 END
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)
      INTO v_balance;
    IF v_balance < 0 THEN
      RAISE EXCEPTION 'This change would leave the supplier overpaid. Reduce the payments first.';
    END IF;
  END IF;

  INSERT INTO public.purchase_orders (id, shop_id, supplier_id, supplier_name, status, reference, purchase_date,
      location_id, notes, subtotal, discount, tax, other_charges, grand_total, created_by)
  VALUES (v_id, v_shop, v_supplier, v_sname, v_status::public.po_status, NULLIF(btrim(p_purchase->>'reference'),''),
      v_date, v_loc, NULLIF(btrim(p_purchase->>'notes'),''), v_sub, v_disc, v_tax, v_other, v_total, auth.uid())
  ON CONFLICT (id) DO UPDATE SET
      supplier_id = EXCLUDED.supplier_id, supplier_name = EXCLUDED.supplier_name, status = EXCLUDED.status,
      reference = EXCLUDED.reference, purchase_date = EXCLUDED.purchase_date, location_id = EXCLUDED.location_id,
      notes = EXCLUDED.notes, subtotal = EXCLUDED.subtotal, discount = EXCLUDED.discount, tax = EXCLUDED.tax,
      other_charges = EXCLUDED.other_charges, grand_total = EXCLUDED.grand_total, updated_at = now()
  WHERE public.purchase_orders.shop_id = EXCLUDED.shop_id;

  DELETE FROM public.po_items WHERE po_id = v_id;   -- safe: status draft/ordered => nothing received
  INSERT INTO public.po_items (po_id, product_id, variant_id, qty_expected, qty_received, unit_cost, discount)
  SELECT v_id, (e->>'product_id')::uuid, NULLIF(e->>'variant_id','')::uuid, (e->>'quantity')::integer, 0,
         (e->>'unit_cost')::numeric, COALESCE(NULLIF(e->>'discount','')::numeric, 0)
    FROM jsonb_array_elements(p_items) e;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.set_purchase_status(p_shop_id uuid, p_purchase_id uuid, p_status text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_cur public.po_status; v_sup uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF NOT public.is_shop_owner(p_shop_id) THEN RAISE EXCEPTION 'Only owners can manage purchases' USING ERRCODE = '42501'; END IF;
  IF p_status NOT IN ('ordered','cancelled') THEN RAISE EXCEPTION 'Invalid status'; END IF;
  -- Same lock order as record_supplier_payment: supplier, then purchase.
  SELECT supplier_id INTO v_sup FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id;
  IF v_sup IS NOT NULL THEN
    PERFORM 1 FROM public.suppliers WHERE id = v_sup AND shop_id = p_shop_id FOR UPDATE;
  END IF;
  SELECT status INTO v_cur FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF p_status = 'ordered' AND v_cur <> 'draft' THEN RAISE EXCEPTION 'Only a draft can be marked as ordered'; END IF;
  IF p_status = 'cancelled' THEN
    IF v_cur NOT IN ('draft','ordered') THEN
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
END $$;

-- ─── receive_purchase ────────────────────────────────────────────────────────
-- p_lines: [{item_id, quantity}]  -- only received quantities add stock.
-- Stock goes through record_inventory_movement (RECEIVE) so every existing
-- stock rule, lock, level update and ledger/legacy row is reused unchanged.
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

  -- The purchase row is the serialisation point for this purchase.
  SELECT * INTO v_po FROM public.purchase_orders WHERE id = p_purchase_id AND shop_id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;

  SELECT shop_id, purchase_id INTO v_prev FROM public.purchase_receipts WHERE id = p_receipt_id;
  IF FOUND THEN
    IF v_prev.shop_id = p_shop_id AND v_prev.purchase_id = p_purchase_id THEN
      RETURN v_po.status::text;                      -- replay: already applied
    END IF;
    RAISE EXCEPTION 'Sync conflict: this receipt id is already used by another purchase.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  IF v_po.status NOT IN ('draft','ordered','partial') THEN
    RAISE EXCEPTION 'This purchase cannot be received (status: %)', v_po.status;
  END IF;
  IF v_po.location_id IS NULL THEN RAISE EXCEPTION 'This purchase has no destination location'; END IF;

  IF (SELECT count(DISTINCT e->>'item_id') FROM jsonb_array_elements(p_lines) e)
     <> jsonb_array_length(p_lines) THEN
    RAISE EXCEPTION 'The same item appears twice in this receipt';
  END IF;

  -- Validate every line before touching stock.
  FOR v_line IN
    SELECT i.id, i.qty_expected, i.qty_received, (e->>'quantity')::integer AS qty
      FROM jsonb_array_elements(p_lines) e
      LEFT JOIN public.po_items i ON i.id = (e->>'item_id')::uuid AND i.po_id = p_purchase_id
  LOOP
    IF v_line.id IS NULL THEN RAISE EXCEPTION 'Item does not belong to this purchase'; END IF;
    IF v_line.qty IS NULL OR v_line.qty < 1 THEN RAISE EXCEPTION 'Received quantity must be at least 1'; END IF;
    IF v_line.qty > v_line.qty_expected - v_line.qty_received THEN
      RAISE EXCEPTION 'Cannot receive more than the quantity still expected (expected %, already received %, now %)',
        v_line.qty_expected, v_line.qty_received, v_line.qty;
    END IF;
  END LOOP;

  INSERT INTO public.purchase_receipts (id, shop_id, purchase_id, received_by) VALUES (p_receipt_id, p_shop_id, p_purchase_id, auth.uid());

  -- Deterministic lock order (product, variant) so concurrent receipts cannot deadlock.
  FOR v_line IN
    SELECT i.id, i.product_id, i.variant_id, i.unit_cost, i.discount, i.qty_expected, (e->>'quantity')::integer AS qty
      FROM jsonb_array_elements(p_lines) e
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

    v_eff := (v_line.qty_expected * v_line.unit_cost - v_line.discount) / v_line.qty_expected;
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
  RETURN v_status::text;
END $$;

-- ─── record_supplier_payment ─────────────────────────────────────────────────
-- p_payment: {id, shop_id, supplier_id, purchase_id?, amount, paid_on?, method, reference?, notes?}
CREATE OR REPLACE FUNCTION public.record_supplier_payment(p_payment jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id       uuid := (p_payment->>'id')::uuid;
  v_shop     uuid := (p_payment->>'shop_id')::uuid;
  v_supplier uuid := (p_payment->>'supplier_id')::uuid;
  v_po_id    uuid := NULLIF(p_payment->>'purchase_id','')::uuid;
  v_amount   numeric := (p_payment->>'amount')::numeric;
  v_method   text := lower(COALESCE(p_payment->>'method',''));
  v_prev     record;
  v_po       record;
  v_paid     numeric;
  v_balance  numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can record supplier payments' USING ERRCODE = '42501';
  END IF;
  IF v_id IS NULL THEN RAISE EXCEPTION 'A payment id is required'; END IF;
  IF v_amount IS NULL OR v_amount <= 0 OR v_amount > 1000000000 THEN RAISE EXCEPTION 'Payment amount must be greater than zero'; END IF;
  IF round(v_amount, 2) <> v_amount THEN RAISE EXCEPTION 'Payment amount can have at most 2 decimals'; END IF;
  IF v_method NOT IN ('cash','mpesa','bank','cheque','other') THEN RAISE EXCEPTION 'Choose a payment method'; END IF;

  -- Serialise all payments of one supplier.
  PERFORM 1 FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;

  SELECT shop_id, supplier_id INTO v_prev FROM public.supplier_payments WHERE id = v_id;
  IF FOUND THEN
    IF v_prev.shop_id = v_shop AND v_prev.supplier_id = v_supplier THEN RETURN v_id; END IF;
    RAISE EXCEPTION 'Sync conflict: this payment id is already used.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  IF v_po_id IS NOT NULL THEN
    SELECT id, status, grand_total INTO v_po FROM public.purchase_orders
     WHERE id = v_po_id AND shop_id = v_shop AND supplier_id = v_supplier FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found for this supplier'; END IF;
    IF v_po.status IN ('draft','cancelled') THEN RAISE EXCEPTION 'Payments cannot be recorded on a % purchase', v_po.status; END IF;
    SELECT COALESCE(sum(amount),0) INTO v_paid FROM public.supplier_payments WHERE purchase_id = v_po_id;
    IF v_paid + v_amount > v_po.grand_total THEN
      RAISE EXCEPTION 'Payment is more than what is still owed on this purchase (owed: %)', v_po.grand_total - v_paid;
    END IF;
    -- Supplier-wide cap too: account payments are not allocated to a purchase, so
    -- the per-purchase total alone could let a supplier be paid twice over.
    SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                      WHERE supplier_id = v_supplier AND shop_id = v_shop AND status IN ('ordered','partial','received')),0)
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier),0)
      INTO v_balance;
    IF v_amount > v_balance THEN
      RAISE EXCEPTION 'Payment is more than the total owed to this supplier (owed: %)', GREATEST(v_balance, 0);
    END IF;
  ELSE
    SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                      WHERE supplier_id = v_supplier AND shop_id = v_shop AND status IN ('partial','received')),0)
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier),0)
      INTO v_balance;
    IF v_amount > v_balance THEN
      RAISE EXCEPTION 'Payment is more than the outstanding balance (owed: %)', GREATEST(v_balance, 0);
    END IF;
  END IF;

  INSERT INTO public.supplier_payments (id, shop_id, supplier_id, purchase_id, amount, paid_on, method, reference, notes, created_by)
  VALUES (v_id, v_shop, v_supplier, v_po_id, v_amount, COALESCE(NULLIF(p_payment->>'paid_on','')::date, current_date),
          v_method, NULLIF(btrim(p_payment->>'reference'),''), NULLIF(btrim(p_payment->>'notes'),''), auth.uid());
  RETURN v_id;
END $$;

-- ─── Supplier totals (one definition, used by the UI) ────────────────────────
CREATE OR REPLACE FUNCTION public.get_supplier_summaries(p_shop_id uuid)
RETURNS TABLE (supplier_id uuid, total_purchases numeric, total_payments numeric, outstanding numeric)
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
                    WHERE o.supplier_id = s.id AND o.status IN ('partial','received')), 0),
         COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0),
         COALESCE((SELECT sum(o.grand_total) FROM public.purchase_orders o
                    WHERE o.supplier_id = s.id AND o.status IN ('partial','received')), 0)
         - COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0)
    FROM public.suppliers s WHERE s.shop_id = p_shop_id;
END $$;

-- ─── Function privileges ─────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.blend_average_cost(integer, numeric, integer, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._put_inventory_cost(uuid, uuid, uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_transfer_in_cost() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_block_delete_purchased_product() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_block_delete_purchased_variant() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_inventory_cost(uuid, uuid, uuid, uuid, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_supplier(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_supplier(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_purchase(jsonb, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_purchase_status(uuid, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.receive_purchase(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.record_supplier_payment(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_supplier_summaries(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.blend_average_cost(integer, numeric, integer, numeric),
  public.set_inventory_cost(uuid, uuid, uuid, uuid, numeric),
  public.save_supplier(jsonb), public.delete_supplier(uuid, uuid),
  public.save_purchase(jsonb, jsonb), public.set_purchase_status(uuid, uuid, text),
  public.receive_purchase(uuid, uuid, uuid, jsonb), public.record_supplier_payment(jsonb),
  public.get_supplier_summaries(uuid)
  TO authenticated, service_role;

COMMIT;
