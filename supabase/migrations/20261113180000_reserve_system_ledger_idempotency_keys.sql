-- 20261113180000_reserve_system_ledger_idempotency_keys.sql
--
-- Phase 1b follow-up: same-shop LEDGER-KEY squatting
-- (tests/db/ledgerKeySquatting.db.test.ts).
--
-- record_sale, void_sale, process_customer_return and transfer_stock insert
-- inventory_movements rows with system-derived idempotency keys
--   <sale key|sale id>:item:<item id>, <sale key|sale id>:ord:<n>,
--   void:<sale id>:<item id>, return:<return id>,
--   transfer_out:<id>, transfer_in:<id>
-- using ON CONFLICT (shop_id, idempotency_key) DO NOTHING. record_inventory_movement
-- (and the record_stock_movement wrapper that forwards to it) accepted ANY
-- client key, so a member of the same shop who knew a colleague's pending ids
-- could claim the derived key first: the colleague's sale / void / return then
-- applied its stock change with its ledger row silently skipped.
--
-- Fix, two parts (each body is the 20261113170000 definition plus ONE change):
--   1. record_inventory_movement rejects client keys of those shapes (SQLSTATE
--      22023, "Invalid idempotency_key ... reserved").
--   2. record_sale can still be made to derive a taken key by itself: a sale
--      WITHOUT client item ids derives <sale key|sale id>:ord:<n>, and the
--      sale key is client text, so an attacker's own sale with
--      idempotency_key = <victim sale id> pre-claims the victim's keys. The
--      derived insert now checks ROW_COUNT and raises "Sync conflict:" (23505,
--      DETAIL sync_conflict) instead of silently skipping, which rolls the
--      whole sale back: a visible, permanent failure, never stock without a
--      ledger row. A legitimate retry returns at the idempotency checks before
--      reaching this point, so it is unaffected.
-- Signatures, SECURITY DEFINER, search_path and grants are unchanged;
-- process_customer_return, void_sale and transfer_stock are NOT touched (their
-- keys cannot be produced through record_sale, and part 1 closes the other
-- route).
--
-- Not covered here: rows already squatted before this migration is deployed
-- (a read-only detection query is in the review report).

BEGIN;

-- ─── record_sale ─────────────────────────────────────────────────────────────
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
    );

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

-- ─── record_inventory_movement ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_inventory_movement(
  p_movement jsonb
)
RETURNS uuid AS $$
DECLARE
  v_movement_id     uuid;
  v_shop_id         uuid;
  v_product_id      uuid;
  v_variant_id      uuid;
  v_location_id     uuid;
  v_movement_type   text;
  v_quantity        integer;
  v_abs_qty         integer;
  v_current_qty     integer;
  v_new_qty         integer;
  v_reason          text;
  v_ref_id          uuid;
  v_ref_type        text;
  v_idempotency_key text;
  v_existing_shop   uuid;
  v_existing_user   uuid;
  v_metadata        jsonb;
  v_user            uuid := auth.uid();
  v_created_at      timestamptz;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_movement_id     := COALESCE(NULLIF(p_movement->>'id', '')::uuid, gen_random_uuid());
  v_shop_id         := (p_movement->>'shop_id')::uuid;
  v_product_id      := (p_movement->>'product_id')::uuid;
  v_variant_id      := NULLIF(p_movement->>'variant_id', '')::uuid;
  v_location_id     := NULLIF(p_movement->>'location_id', '')::uuid;
  v_movement_type   := UPPER(p_movement->>'movement_type');
  v_abs_qty         := ABS((p_movement->>'quantity')::integer);
  v_reason          := p_movement->>'reason';
  v_ref_id          := NULLIF(p_movement->>'reference_id', '')::uuid;
  v_ref_type        := p_movement->>'reference_type';
  v_idempotency_key := NULLIF(p_movement->>'idempotency_key', '');
  v_metadata        := COALESCE((p_movement->'metadata'), '{}'::jsonb);
  v_created_at      := COALESCE((p_movement->>'created_at')::timestamptz, now());

  IF v_abs_qty <= 0 THEN
    RAISE EXCEPTION 'Movement quantity must be greater than zero';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = v_user
  ) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  -- Reserved key shapes. record_sale, void_sale, process_customer_return and
  -- transfer_stock write their ledger rows with SYSTEM-DERIVED keys, always
  -- ON CONFLICT (shop_id, idempotency_key) DO NOTHING. A client that could
  -- claim such a key first would make the real operation apply its stock
  -- change while its ledger row is silently skipped. Client keys therefore may
  -- not take any of these shapes (they are never needed: the app's own keys
  -- are adj_<uuid> or a command uuid):
  --   <anything>:item:<uuid>   <anything>:ord:<digits>      (record_sale)
  --   void:...                 return:...                   (void / return)
  --   transfer_out:...         transfer_in:...              (transfer_stock)
  -- Checked after authorization and before any lookup or write.
  IF v_idempotency_key IS NOT NULL AND (
       v_idempotency_key ~* '^(void|return|transfer_out|transfer_in):'
    OR v_idempotency_key ~* ':item:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR v_idempotency_key ~* ':ord:[0-9]+$'
  ) THEN
    RAISE EXCEPTION 'Invalid idempotency_key: this form is reserved for system-generated ledger entries.' USING ERRCODE = '22023';
  END IF;

  -- Idempotency check
  -- Only the SAME shop AND the SAME creator (performed_by) is an idempotent
  -- replay (membership was checked above); any other owner of the id or key
  -- is a conflict, never a success for a movement not made.
  SELECT shop_id, performed_by INTO v_existing_shop, v_existing_user
    FROM public.inventory_movements WHERE id = v_movement_id;
  IF FOUND THEN
    IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN
      RETURN v_movement_id;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;
  IF v_idempotency_key IS NOT NULL THEN
    SELECT id, performed_by INTO v_movement_id, v_existing_user
      FROM public.inventory_movements
     WHERE shop_id = v_shop_id AND idempotency_key = v_idempotency_key;
    IF FOUND THEN
      IF v_existing_user = v_user THEN
        RETURN v_movement_id;
      END IF;
      RAISE EXCEPTION 'Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    v_movement_id := COALESCE(NULLIF(p_movement->>'id', '')::uuid, gen_random_uuid());
  END IF;

  -- Shop scope of the referenced rows. The caller is a member of v_shop_id
  -- only, so the product and any explicit location must belong to THAT shop
  -- before anything below reads or writes stock. A row that does not exist
  -- and a row of another shop give the same error (no existence oracle).
  IF NOT EXISTS (
    SELECT 1 FROM public.products
    WHERE id = v_product_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Product not found';
  END IF;

  IF v_location_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rooms
    WHERE id = v_location_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Determine signed quantity
  IF v_movement_type IN ('RECEIVE', 'RESTOCK', 'ADJUSTMENT_IN', 'RETURN', 'FOUND', 'INITIAL_STOCK') THEN
    v_quantity := v_abs_qty;
  ELSIF v_movement_type IN ('SALE', 'SALE_VOID', 'TRANSFER_OUT', 'ADJUSTMENT_OUT', 'DAMAGE', 'LOSS') THEN
    v_quantity := -v_abs_qty;
  ELSE
    RAISE EXCEPTION 'Invalid movement_type: %', v_movement_type;
  END IF;

  -- If a specific location is targeted for deduction, check location stock first
  IF v_location_id IS NOT NULL AND v_quantity < 0 THEN
    DECLARE
      v_loc_qty integer;
    BEGIN
      SELECT quantity INTO v_loc_qty
      FROM public.inventory_levels
      WHERE shop_id = v_shop_id
        AND room_id = v_location_id
        AND product_id = v_product_id
        AND variant_id IS NOT DISTINCT FROM v_variant_id;
      IF v_loc_qty IS NULL OR v_loc_qty < v_abs_qty THEN
        RAISE EXCEPTION 'Insufficient stock in chosen location (available: %, requested: %)', COALESCE(v_loc_qty, 0), v_abs_qty;
      END IF;
    END;
  END IF;

  -- Always suspend trigger-based level sync and adjust location explicitly once below
  PERFORM set_config('app.skip_level_sync', 'on', true);

  -- Product check and lock
  IF v_variant_id IS NOT NULL THEN
    SELECT v.quantity, COALESCE(v_location_id, p.room_id)
      INTO v_current_qty, v_location_id
      FROM public.product_variants v
      JOIN public.products p ON p.id = v.product_id
     WHERE v.id = v_variant_id AND v.product_id = v_product_id AND p.shop_id = v_shop_id
       FOR UPDATE OF v;

    IF v_current_qty IS NULL THEN
      PERFORM set_config('app.skip_level_sync', 'off', true);
      RAISE EXCEPTION 'Variant not found';
    END IF;

    IF v_quantity < 0 AND v_current_qty < v_abs_qty THEN
      PERFORM set_config('app.skip_level_sync', 'off', true);
      RAISE EXCEPTION 'Insufficient stock (available: %, requested: %)', v_current_qty, v_abs_qty;
    END IF;

    v_new_qty := v_current_qty + v_quantity;
    UPDATE public.product_variants SET quantity = v_new_qty WHERE id = v_variant_id;
  ELSE
    SELECT quantity, COALESCE(v_location_id, room_id) INTO v_current_qty, v_location_id
    FROM public.products
    WHERE id = v_product_id AND shop_id = v_shop_id
    FOR UPDATE;

    IF v_current_qty IS NULL THEN
      PERFORM set_config('app.skip_level_sync', 'off', true);
      RAISE EXCEPTION 'Product not found';
    END IF;

    IF v_quantity < 0 AND v_current_qty < v_abs_qty THEN
      PERFORM set_config('app.skip_level_sync', 'off', true);
      RAISE EXCEPTION 'Insufficient stock (available: %, requested: %)', v_current_qty, v_abs_qty;
    END IF;

    v_new_qty := v_current_qty + v_quantity;
    UPDATE public.products SET quantity = v_new_qty, updated_at = now() WHERE id = v_product_id;
  END IF;

  -- Adjust location inventory_levels directly
  IF v_location_id IS NOT NULL THEN
    PERFORM public.adjust_inventory_level(v_shop_id, v_location_id, v_product_id, v_variant_id, v_quantity);
  END IF;
  PERFORM set_config('app.skip_level_sync', 'off', true);

  -- Insert immutable ledger record
  INSERT INTO public.inventory_movements (
    id, shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after,
    from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at,
    reason, metadata, idempotency_key
  ) VALUES (
    v_movement_id, v_shop_id, v_product_id, v_variant_id, v_movement_type, v_quantity,
    v_current_qty, v_new_qty,
    CASE WHEN v_quantity < 0 THEN v_location_id ELSE NULL END,
    CASE WHEN v_quantity > 0 THEN v_location_id ELSE NULL END,
    v_ref_id, v_ref_type, v_user, v_created_at,
    v_reason, v_metadata, v_idempotency_key
  );

  -- Backwards-compatible legacy stock_movements entry
  INSERT INTO public.stock_movements (
    id, shop_id, product_id, variant_id, type, delta, snapshot_qty,
    device_id, reason, user_id, synced, created_at
  ) VALUES (
    v_movement_id, v_shop_id, v_product_id, v_variant_id,
    CASE WHEN v_quantity > 0 THEN 'IN'::public.movement_type ELSE 'OUT'::public.movement_type END,
    v_abs_qty, v_new_qty,
    COALESCE(p_movement->>'device_id', 'server'),
    CASE
      WHEN v_movement_type IN ('RESTOCK', 'RECEIVE') THEN 'restock'::public.movement_reason
      ELSE 'adjustment'::public.movement_reason
    END,
    v_user, true, v_created_at
  ) ON CONFLICT (id) DO NOTHING;

  RETURN v_movement_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp;

-- Explicit EXECUTE list. Nobody but signed-in users (and the service role)
-- can call it; anon and PUBLIC are refused at the privilege check instead of
-- at the first statement of the body.
REVOKE ALL ON FUNCTION public.record_inventory_movement(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_inventory_movement(jsonb) TO authenticated, service_role;

COMMIT;
