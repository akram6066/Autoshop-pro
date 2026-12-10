-- 20261117120000_sale_item_id_conflict.sql
--
-- record_sale: a sale item id that is already used by ANOTHER sale is now an
-- explicit, permanent "Sync conflict" instead of a raw unique violation.
--
-- sale_items.id is a GLOBAL primary key (not scoped to a shop or a sale). An
-- item id already used by another sale (same shop or another shop), or listed
-- twice in one payload, used to fail at the sale_items insert with a RAW
-- 23505 (constraint sale_items_pkey, no DETAIL). /api/sync turned that into
-- the generic "This already exists. Please use a different name or SKU.", which
-- the client does not treat as permanent: it retried it five times before
-- marking it failed, with misleading wording.
--
-- Now the sale_items insert is ON CONFLICT (id) DO NOTHING followed by a
-- ROW_COUNT check that raises
--   'Sync conflict: ...'  SQLSTATE 23505, DETAIL 'sync_conflict'
-- the same pair every other explicit conflict carries. The raise aborts the
-- whole function call, so the sale row, earlier lines, stock, room levels,
-- customer balance, stock_movements and ledger rows of the failed sale are all
-- rolled back. A legitimate replay of an applied sale never gets here (it
-- returns at the sale id / idempotency key checks), and a concurrent duplicate
-- of the SAME sale still stops at the sales primary key, as before.
--
-- The body is the 20261113180000 definition plus ONE declaration, the
-- ON CONFLICT clause, and the check. Signature, SECURITY DEFINER, search_path
-- and grants are unchanged (CREATE OR REPLACE keeps the grants). Single
-- statement: already atomic, no BEGIN/COMMIT needed.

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

  INSERT INTO public.sales (
    id, shop_id, user_id, total_amount, payment_method,
    delivery_address, customer_id, amount_paid, synced, created_at, idempotency_key, status, invoice_number
  )
  VALUES (
    v_sale_id, v_shop_id, auth.uid(), v_total_amount,
    COALESCE(p_sale->>'payment_method', 'cash'),
    p_sale->>'delivery_address',
    v_customer_id, v_amount_paid, true,
    v_sale_time,
    v_idempotency_key,
    COALESCE(p_sale->>'status', 'completed'),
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
