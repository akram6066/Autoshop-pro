-- 20261125110000_sales_delivery_fee.sql
--
-- Stores the delivery fee of a sale in its own column (it was only folded into
-- total_amount, so a receipt or report could not tell fee from goods).
--
-- Delivery stays OPTIONAL and the fee has NO cap:
--   * no delivery -> delivery_fee = 0;
--   * delivery    -> the fee the cashier entered (any number >= 0);
--   * total_amount = sum(quantity * unit_price) + delivery_fee, checked exactly.
--
-- Schema: sales.delivery_fee numeric, nullable, CHECK (>= 0), DEFAULT 0 for new
--   rows. Existing rows are NOT rewritten: NULL means "not recorded" (their fee,
--   if any, is inside total_amount), which is different from a real 0. Adding a
--   nullable column and a default is a metadata change (no table rewrite).
--
-- record_sale (body = 20261125100000 record_sale; the delivery check there is
--   replaced by the marked [delivery-fee] block, and the INSERT stores the fee):
--   * delivery_fee present  -> must be a JSON number >= 0 (a string, null,
--     boolean, array or object is refused with 22023); total must equal
--     items + fee;
--   * delivery_fee ABSENT   -> legacy payload (queued offline by an older
--     client). Never refused for lacking the field. With a delivery address the
--     fee is stored as total - items (total may not be below the items);
--     without one the total must equal the items and the fee is 0.
--   Validation still runs AFTER the idempotency checks, so a replay of an
--   accepted sale is still answered with its id.
--
-- Signatures, SECURITY DEFINER, search_path and grants are unchanged (CREATE OR
-- REPLACE keeps them). Recovery: forward-fix.

BEGIN;

ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS delivery_fee numeric;
ALTER TABLE public.sales DROP CONSTRAINT IF EXISTS sales_delivery_fee_nonnegative;
ALTER TABLE public.sales
  ADD CONSTRAINT sales_delivery_fee_nonnegative
  CHECK (delivery_fee IS NULL OR delivery_fee >= 0);
ALTER TABLE public.sales ALTER COLUMN delivery_fee SET DEFAULT 0;

CREATE OR REPLACE FUNCTION public.record_sale(
  p_sale  jsonb,
  p_items jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale_id            uuid;
  v_existing_sale_id   uuid;
  v_shop_id            uuid;
  v_item               jsonb;
  v_item_ord           bigint;
  v_has_client_item_id boolean;
  v_item_id            uuid;
  v_product_id         uuid;
  v_variant_id         uuid;
  v_explicit_room_id   uuid;
  v_effective_room_id  uuid;
  v_room_name          text;
  v_room_qty           integer;
  v_direct_room_deduct boolean;
  v_qty                integer;
  v_unit_price         numeric;
  v_prod_qty           integer;
  v_current_qty        integer;
  v_customer_id        uuid;
  v_total_amount       numeric;
  v_amount_paid        numeric;
  v_debt               numeric;
  v_idempotency_key    text;
  v_original_price     numeric;
  v_override_reason    text;
  v_invoice_number     text;
  v_prod_room_id       uuid;
  v_sale_time          timestamptz;
  v_movement_idem_key  text;
  v_existing_shop      uuid;
  v_existing_user      uuid;
  v_ledger_rows        integer;
  v_item_rows          integer;
  v_items_total        numeric;
  v_bad_items          integer;
  v_delivery_fee       numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_sale_id := (p_sale->>'id')::uuid;
  v_shop_id := (p_sale->>'shop_id')::uuid;
  v_idempotency_key := NULLIF(btrim(COALESCE(p_sale->>'idempotency_key', '')), '');
  v_invoice_number := p_sale->>'invoice_number';
  v_sale_time := COALESCE((p_sale->>'created_at')::timestamptz, now());

  -- Authorization FIRST: nothing below may answer for a shop the caller is
  -- not a member of (no existence oracle for other shops' ids / keys).
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- Idempotency check 1: UUID. Only the SAME shop AND the SAME creator is an
  -- idempotent replay; any other owner of the id (another shop, or another
  -- member of this shop) is a conflict, never a success for a sale not
  -- recorded. Every legitimate retry is made by the creator: /api/sync only
  -- runs a command for its owner_user_id, and the online fallback reuses the
  -- same session.
  SELECT shop_id, user_id INTO v_existing_shop, v_existing_user
    FROM public.sales WHERE id = v_sale_id;
  IF FOUND THEN
    IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN
      RETURN v_sale_id;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Idempotency check 2: idempotency_key (globally UNIQUE), same rule.
  IF v_idempotency_key IS NOT NULL THEN
    SELECT id, shop_id, user_id
      INTO v_existing_sale_id, v_existing_shop, v_existing_user
      FROM public.sales
     WHERE idempotency_key = v_idempotency_key
     LIMIT 1;
    IF FOUND THEN
      IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN
        RETURN v_existing_sale_id;
      END IF;
      RAISE EXCEPTION 'Sync conflict: this idempotency key is already used by another shop or user. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
  END IF;

  v_total_amount := (p_sale->>'total_amount')::numeric;
  v_amount_paid  := COALESCE((p_sale->>'amount_paid')::numeric, v_total_amount);
  v_customer_id  := NULLIF(btrim(COALESCE(p_sale->>'customer_id', '')), '')::uuid;

  IF v_customer_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.customers
      WHERE id = v_customer_id AND shop_id = v_shop_id
    ) THEN
      RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- [sales-integrity:begin] Money fields are validated BEFORE anything is
  -- written. Runs after the idempotency checks, so a replay of a sale that was
  -- accepted earlier still returns its id. Prices stay free: a line may be sold
  -- at ANY price >= 0 (above or below the catalog price).
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Invalid sale: it has no items' USING ERRCODE = '22023';
  END IF;

  IF v_total_amount IS NULL OR v_total_amount < 0 THEN
    RAISE EXCEPTION 'Invalid sale: the total must be 0 or more' USING ERRCODE = '22023';
  END IF;

  IF v_amount_paid < 0 THEN
    RAISE EXCEPTION 'Invalid sale: the amount paid cannot be negative' USING ERRCODE = '22023';
  END IF;

  -- Money received beyond the sale becomes customer credit through a customer
  -- payment (record_customer_payment: one audited path), never through a sale.
  IF round(v_amount_paid, 2) > round(v_total_amount, 2) THEN
    RAISE EXCEPTION 'Invalid sale: the amount paid cannot exceed the sale total. Record the extra money as a customer payment.' USING ERRCODE = '22023';
  END IF;

  -- The unpaid part of a sale is customer debt: it needs a customer to hold it.
  IF v_customer_id IS NULL AND round(v_total_amount, 2) - round(v_amount_paid, 2) > 0 THEN
    RAISE EXCEPTION 'Invalid sale: a credit or partly paid sale needs a customer' USING ERRCODE = '22023';
  END IF;

  SELECT count(*) FILTER (
           WHERE (e.value->>'unit_price') IS NULL
              OR (e.value->>'unit_price')::numeric < 0
              OR (e.value->>'quantity') IS NULL
         ),
         COALESCE(sum(
           (e.value->>'quantity')::numeric * COALESCE((e.value->>'unit_price')::numeric, 0)
         ), 0)
    INTO v_bad_items, v_items_total
    FROM jsonb_array_elements(p_items) AS e(value);

  IF v_bad_items > 0 THEN
    RAISE EXCEPTION 'Invalid sale: every item needs a quantity and a price of 0 or more' USING ERRCODE = '22023';
  END IF;

  -- [sales-integrity:end]

  -- [delivery-fee:begin] Delivery is optional; no delivery means a fee of 0.
  -- A payload that carries delivery_fee must carry a non-negative JSON number,
  -- and total = items + that fee exactly (no cap on the fee). A payload WITHOUT
  -- the key is a legacy one (queued by an older client, which folded the fee
  -- into total_amount): it is never refused for lacking the field. For those
  -- the fee is derived (total - items when the sale has a delivery address,
  -- otherwise the total must equal the items and the fee is 0). Present but
  -- malformed (string, null, boolean, object, array) is refused.
  IF p_sale ? 'delivery_fee' THEN
    IF jsonb_typeof(p_sale->'delivery_fee') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Invalid sale: the delivery fee must be a number' USING ERRCODE = '22023';
    END IF;
    v_delivery_fee := (p_sale->>'delivery_fee')::numeric;
    IF v_delivery_fee < 0 THEN
      RAISE EXCEPTION 'Invalid sale: the delivery fee cannot be negative' USING ERRCODE = '22023';
    END IF;
    IF round(v_total_amount, 2) <> round(v_items_total + v_delivery_fee, 2) THEN
      RAISE EXCEPTION 'Invalid sale: the total does not match the items plus the delivery fee' USING ERRCODE = '22023';
    END IF;
  ELSIF NULLIF(btrim(COALESCE(p_sale->>'delivery_address', '')), '') IS NOT NULL THEN
    IF round(v_total_amount, 2) < round(v_items_total, 2) THEN
      RAISE EXCEPTION 'Invalid sale: the total is less than the items' USING ERRCODE = '22023';
    END IF;
    v_delivery_fee := round(v_total_amount, 2) - round(v_items_total, 2);
  ELSIF round(v_total_amount, 2) <> round(v_items_total, 2) THEN
    RAISE EXCEPTION 'Invalid sale: the total does not match the items' USING ERRCODE = '22023';
  ELSE
    v_delivery_fee := 0;
  END IF;
  -- [delivery-fee:end]

  INSERT INTO public.sales (
    id, shop_id, user_id, total_amount, payment_method,
    delivery_address, delivery_fee, customer_id, amount_paid, synced, created_at, idempotency_key, status, invoice_number
  )
  VALUES (
    v_sale_id, v_shop_id, auth.uid(), v_total_amount,
    COALESCE(p_sale->>'payment_method', 'cash'),
    p_sale->>'delivery_address',
    v_delivery_fee,
    v_customer_id, v_amount_paid, true,
    v_sale_time,
    v_idempotency_key,
    'completed', -- never a client-supplied status (a voided sale is only made by void_sale)
    v_invoice_number
  );

  v_debt := v_total_amount - v_amount_paid;
  IF v_customer_id IS NOT NULL AND v_debt > 0 THEN
    UPDATE public.customers
    SET balance = balance - v_debt, updated_at = now()
    WHERE id = v_customer_id;
  END IF;

  FOR v_item, v_item_ord IN
    SELECT value, ordinality FROM jsonb_array_elements(p_items) WITH ORDINALITY
  LOOP
    v_has_client_item_id := NULLIF(btrim(COALESCE(v_item->>'id', '')), '') IS NOT NULL;
    v_item_id := COALESCE(NULLIF(btrim(COALESCE(v_item->>'id', '')), '')::uuid, gen_random_uuid());
    v_product_id := (v_item->>'product_id')::uuid;
    v_variant_id := NULLIF(btrim(COALESCE(v_item->>'variant_id', '')), '')::uuid;
    v_explicit_room_id := NULLIF(btrim(COALESCE(v_item->>'room_id', '')), '')::uuid;
    v_qty        := (v_item->>'quantity')::integer;
    v_unit_price := (v_item->>'unit_price')::numeric;
    v_original_price := (v_item->>'original_price')::numeric;
    v_override_reason := v_item->>'override_reason';

    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Sale item quantity must be greater than 0';
    END IF;

    -- Lock parent product row first (enforces shop isolation for both base & variant items)
    SELECT room_id, quantity INTO v_prod_room_id, v_prod_qty
      FROM public.products
     WHERE id = v_product_id AND shop_id = v_shop_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found in this shop', v_product_id;
    END IF;

    IF v_variant_id IS NOT NULL THEN
      SELECT quantity INTO v_current_qty
        FROM public.product_variants
       WHERE id = v_variant_id AND product_id = v_product_id
       FOR UPDATE;

      IF v_current_qty IS NULL THEN
        RAISE EXCEPTION 'Variant % not found for product %', v_variant_id, v_product_id;
      END IF;
    ELSE
      v_current_qty := v_prod_qty;
    END IF;

    IF v_current_qty < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock (available: %, requested: %)', v_current_qty, v_qty;
    END IF;

    -- Resolve room and lock room-level stock
    v_effective_room_id := NULL;
    v_room_qty := NULL;
    v_direct_room_deduct := false;

    IF v_explicit_room_id IS NOT NULL THEN
      SELECT name INTO v_room_name
        FROM public.rooms
       WHERE id = v_explicit_room_id AND shop_id = v_shop_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected location does not belong to this shop' USING ERRCODE = '42501';
      END IF;

      SELECT quantity INTO v_room_qty
        FROM public.inventory_levels
       WHERE room_id = v_explicit_room_id
         AND product_id = v_product_id
         AND variant_id IS NOT DISTINCT FROM v_variant_id
       FOR UPDATE;

      IF v_room_qty IS NULL OR v_room_qty < v_qty THEN
        RAISE EXCEPTION 'Insufficient stock in "%" (available: %)', v_room_name, COALESCE(v_room_qty, 0);
      END IF;

      v_effective_room_id := v_explicit_room_id;
      v_direct_room_deduct := true;
    ELSE
      -- Legacy / offline-fallback caller without room_id:
      -- Prefer a single room holding >= v_qty (primary room_id first, then largest room).
      SELECT room_id, quantity INTO v_effective_room_id, v_room_qty
        FROM public.inventory_levels
       WHERE product_id = v_product_id
         AND variant_id IS NOT DISTINCT FROM v_variant_id
         AND quantity >= v_qty
       ORDER BY (room_id IS NOT DISTINCT FROM v_prod_room_id) DESC, quantity DESC, id
       LIMIT 1
       FOR UPDATE;

      IF FOUND THEN
        v_direct_room_deduct := true;
      ELSE
        -- Multi-room split legacy sale or legacy unseeded product: let apply_total_delta_to_levels run once
        v_effective_room_id := v_prod_room_id;
        v_room_qty := NULL;
        v_direct_room_deduct := false;
      END IF;
    END IF;

    -- Deterministic per-line idempotency key so multiple lines of the same product
    -- from different rooms in one sale never collide in inventory_movements.
    v_movement_idem_key := CASE
      WHEN v_has_client_item_id THEN COALESCE(v_idempotency_key, v_sale_id::text) || ':item:' || v_item_id::text
      ELSE COALESCE(v_idempotency_key, v_sale_id::text) || ':ord:' || v_item_ord::text
    END;

    INSERT INTO public.sale_items (
      id, sale_id, product_id, variant_id, room_id, quantity, unit_price, original_price, override_reason
    )
    VALUES (
      v_item_id, v_sale_id, v_product_id, v_variant_id, v_effective_room_id,
      v_qty, v_unit_price, v_original_price, v_override_reason
    )
    ON CONFLICT (id) DO NOTHING;

    -- sale_items.id is a global primary key: the id is already used by another
    -- sale (or by an earlier line of this payload). The sale row above is new in
    -- this call, so this is never a replay of this sale. Raising aborts the call
    -- and rolls back everything it did so far.
    GET DIAGNOSTICS v_item_rows = ROW_COUNT;
    IF v_item_rows = 0 THEN
      RAISE EXCEPTION 'Sync conflict: this sale item id is already used by another sale. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;

    -- Suspend total->level sync trigger when adjusting the exact room directly
    -- so neither totals nor room balances can ever be deducted twice.
    IF v_direct_room_deduct THEN
      PERFORM set_config('app.skip_level_sync', 'on', true);
    ELSE
      PERFORM set_config('app.skip_level_sync', 'off', true);
    END IF;

    IF v_variant_id IS NOT NULL THEN
      UPDATE public.product_variants
         SET quantity = quantity - v_qty
       WHERE id = v_variant_id;
    ELSE
      UPDATE public.products
         SET quantity = quantity - v_qty,
             updated_at = now()
       WHERE id = v_product_id;
    END IF;

    IF v_direct_room_deduct THEN
      PERFORM public.adjust_inventory_level(
        v_shop_id, v_effective_room_id, v_product_id, v_variant_id, -v_qty
      );
      PERFORM set_config('app.skip_level_sync', 'off', true);
    END IF;

    -- Legacy stock_movements
    INSERT INTO public.stock_movements (
      shop_id, product_id, variant_id, type, delta, snapshot_qty,
      device_id, reason, user_id, synced, created_at
    )
    VALUES (
      v_shop_id, v_product_id, v_variant_id, 'OUT', v_qty,
      v_current_qty - v_qty,
      COALESCE(p_sale->>'device_id', 'server'),
      'sale', auth.uid(), true, v_sale_time
    );

    -- Immutable inventory_movements ledger
    INSERT INTO public.inventory_movements (
      shop_id, product_id, variant_id, movement_type, quantity,
      quantity_before, quantity_after, from_location_id, to_location_id,
      reference_id, reference_type, performed_by, created_at, reason,
      metadata, idempotency_key
    )
    VALUES (
      v_shop_id, v_product_id, v_variant_id, 'SALE', -v_qty,
      v_current_qty, v_current_qty - v_qty,
      v_effective_room_id, NULL,
      v_sale_id, 'sale', auth.uid(), v_sale_time,
      'Sale #' || COALESCE(v_invoice_number, substring(v_sale_id::text from 1 for 8)),
      jsonb_build_object(
        'sale_id', v_sale_id,
        'sale_item_id', v_item_id,
        'invoice_number', v_invoice_number,
        'unit_price', v_unit_price,
        'original_price', v_original_price,
        'override_reason', v_override_reason,
        'payment_method', COALESCE(p_sale->>'payment_method', 'cash'),
        'customer_id', v_customer_id,
        'room_id', v_effective_room_id,
        'room_qty_before', v_room_qty,
        'room_qty_after', CASE WHEN v_room_qty IS NOT NULL THEN v_room_qty - v_qty ELSE NULL END
      ),
      v_movement_idem_key
    )
    ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    -- The derived key was already taken by ANOTHER operation (a legitimate
    -- retry of this sale never gets here: it returned at the idempotency
    -- checks above). Silently skipping would leave this line's stock change
    -- without its ledger row, so refuse: the whole sale rolls back and the
    -- client shows a permanent, visible conflict.
    GET DIAGNOSTICS v_ledger_rows = ROW_COUNT;
    IF v_ledger_rows = 0 THEN
      RAISE EXCEPTION 'Sync conflict: this sale line''s ledger key is already used by another operation. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
  END LOOP;

  RETURN v_sale_id;
END;
$$;

COMMIT;
