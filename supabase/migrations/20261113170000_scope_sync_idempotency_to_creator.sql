-- 20261113170000_scope_sync_idempotency_to_creator.sql
--
-- Phase 1b: same-shop id squatting in the sync RPCs.
--
-- 20261113160000 made id / idempotency-key matches shop-scoped. A member of
-- the SAME shop who learned a colleague's pending id could still use it
-- first; the colleague's real operation then returned SUCCESS without being
-- applied (tests/db/crossShopIdempotency.db.test.ts, "same-shop" cases).
--
-- Fix (each function is the 20261113160000 body, edited only here): an
-- existing id / key is an idempotent replay ONLY when both its shop and its
-- recorded creator match the authenticated caller:
--   record_sale                sales.user_id
--   record_customer_payment    customer_payments.user_id
--   record_inventory_movement  inventory_movements.performed_by
--   process_customer_return    customer_returns.user_id
-- Anything else raises "Sync conflict: ..." (SQLSTATE 23505), a permanent,
-- visible failure on the client. Every legitimate retry is made by the
-- creator (/api/sync runs a command only for its owner_user_id; the online
-- fallback reuses the same session), so same-user offline retries still
-- return the original id and change nothing.
-- Every such conflict is raised with DETAIL = 'sync_conflict'. /api/sync reads
-- SQLSTATE + DETAIL (PostgREST: error.details) to return the stable code
-- "idempotency_conflict" for a recovery command, so the client never has to
-- recognise the conflict by the wording of the message. A raw unique violation
-- (23505 without that DETAIL) is a different, non-terminal case.
--
-- ALSO in this file (record_inventory_movement only; found in the Phase 1b
-- review, present since 20261027160000):
--   * the product and any explicit location_id must belong to the caller's
--     shop BEFORE any stock is read or written. Before, the location-stock
--     check ran first and read inventory_levels by room + product with no
--     shop filter, so a member of shop A who knew shop B's room and product
--     ids got "Insufficient stock ... (available: N ...)" for B's stock, and
--     an inbound movement could insert an inventory_levels row of shop A
--     into B's room. "does not exist" and "belongs to another shop" now give
--     the same error, so neither id is an oracle;
--   * the location-stock lookup is also scoped to shop_id;
--   * search_path is pinned to public, pg_temp (it was unpinned);
--   * EXECUTE is revoked from PUBLIC and anon (anon already failed at the
--     auth.uid() check) and granted to authenticated and service_role
--     (authenticated was the only explicit grant; service_role keeps the
--     access it had through Supabase's default function privileges).
--
-- record_stock_movement (the legacy wrapper that forwards to
-- record_inventory_movement) is redefined below with a pinned search_path and
-- EXECUTE revoked from PUBLIC and anon.
--
-- create_product_variants (new, below) is the all-or-nothing batch insert
-- behind the CREATE_VARIANTS sync command. The command used to be a PostgREST
-- upsert with ignoreDuplicates: a batch containing an id that belongs to
-- another shop or product silently skipped that row and still saved the
-- others, so a partial batch could be written. It is SECURITY INVOKER, so
-- every existing RLS policy on product_variants (pv_insert: membership of the
-- product's shop) still applies to the caller, and any failure rolls the whole
-- batch back with the rest of the transaction.
--
-- Unchanged: signatures, return types, SECURITY DEFINER, and (for the other
-- three RPCs) search_path and all grants (CREATE OR REPLACE keeps them). Not
-- in scope: manage_customer, the quarantine registry.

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
  END LOOP;

  RETURN v_sale_id;
END;
$$;

-- ─── record_customer_payment ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_customer_payment(
  p_payment jsonb
)
RETURNS uuid AS $$
DECLARE
  v_payment_id  uuid;
  v_shop_id     uuid;
  v_customer_id uuid;
  v_amount      numeric;
  v_existing_shop uuid;
  v_existing_user uuid;
BEGIN
  -- A) Validate Session
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_payment_id  := COALESCE(NULLIF(p_payment->>'id', '')::uuid, gen_random_uuid());
  v_shop_id     := (p_payment->>'shop_id')::uuid;
  v_customer_id := (p_payment->>'customer_id')::uuid;
  v_amount      := (p_payment->>'amount')::numeric;

  -- B) Verify Shop Membership FIRST (no existence oracle for other shops)
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- C) Idempotency Check: only the SAME shop AND the SAME creator is an
  --    idempotent replay; any other owner of the id (another shop, or another
  --    member of this shop) is a conflict, never a success for a payment not
  --    recorded. Runs before D) so a replay of an applied payment returns its
  --    original id.
  SELECT shop_id, user_id INTO v_existing_shop, v_existing_user
    FROM public.customer_payments WHERE id = v_payment_id;
  IF FOUND THEN
    IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN
      RETURN v_payment_id;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this payment id is already used by another shop or user. The payment was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- D) Verify Customer Ownership
  IF NOT EXISTS (
    SELECT 1 FROM public.customers
    WHERE id = v_customer_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- E) Insert Payment (Force auth.uid())
  INSERT INTO public.customer_payments (
    id, shop_id, customer_id, amount, note, user_id, created_at
  )
  VALUES (
    v_payment_id,
    v_shop_id,
    v_customer_id,
    v_amount,
    NULLIF(p_payment->>'note', ''),
    auth.uid(),
    COALESCE((p_payment->>'created_at')::timestamptz, now())
  );

  -- F) Atomic Balance Update
  UPDATE public.customers
  SET balance = balance + v_amount,
      updated_at = now()
  WHERE id = v_customer_id;

  RETURN v_payment_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp;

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

-- ─── record_stock_movement (legacy wrapper of record_inventory_movement) ─────
-- Prior definition: 20261008130000_inventory_movements_ledger.sql (section 12),
-- verbatim except: search_path pinned (it was unpinned), the movement_type
-- enum is schema-qualified, and EXECUTE is revoked from PUBLIC and anon
-- (granted before only to authenticated; service_role keeps its access).
-- It only maps the legacy {type, delta, reason} shape onto
-- record_inventory_movement, which does every authorization, shop-scope and
-- idempotency check above. Defined here (CREATE OR REPLACE) so it does not
-- depend on the earlier definition being present.
CREATE OR REPLACE FUNCTION public.record_stock_movement(
  p_movement jsonb
)
RETURNS uuid AS $$
DECLARE
  v_movement_id uuid;
  v_shop_id     uuid;
  v_product_id  uuid;
  v_variant_id  uuid;
  v_delta       integer;
  v_type        public.movement_type;
  v_reason_str  text;
  v_mtype       text;
BEGIN
  v_type       := (p_movement->>'type')::public.movement_type;
  v_reason_str := COALESCE(p_movement->>'reason', 'adjustment');

  IF v_type = 'IN' THEN
    IF v_reason_str = 'restock' THEN v_mtype := 'RESTOCK';
    ELSE v_mtype := 'ADJUSTMENT_IN'; END IF;
  ELSE
    IF v_reason_str = 'damage' THEN v_mtype := 'DAMAGE';
    ELSIF v_reason_str = 'loss' THEN v_mtype := 'LOSS';
    ELSE v_mtype := 'ADJUSTMENT_OUT'; END IF;
  END IF;

  RETURN public.record_inventory_movement(
    p_movement || jsonb_build_object('movement_type', v_mtype, 'quantity', (p_movement->>'delta')::integer)
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION public.record_stock_movement(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_movement(jsonb) TO authenticated, service_role;

-- ─── create_product_variants (atomic CREATE_VARIANTS batch) ──────────────────
-- SECURITY INVOKER on purpose: the INSERT below runs as the caller, so the
-- pv_insert RLS policy (membership of the product's shop) is enforced exactly
-- as for the PostgREST insert it replaces, and so is pv_select for the
-- visibility check. A row that fails any check raises, which aborts the
-- statement and the transaction: either every variant of the batch exists
-- afterwards or none was written by this call.
--   * a batch id that already exists UNDER THE SAME PRODUCT is a replay (kept
--     as is, never overwritten: quantity / price may have changed since);
--   * a batch id that exists under another product, or that the caller cannot
--     see (another shop's variant), raises "Sync conflict:" (23505), the
--     permanent, visible failure the client already understands;
--   * a variant for a product of a shop the caller does not belong to is
--     refused by RLS (42501); a duplicate (product_id, size) violates the
--     table's UNIQUE constraint (23505). Both abort the whole batch.
-- Returns the number of variants this call inserted (0 for a pure replay).
CREATE OR REPLACE FUNCTION public.create_product_variants(
  p_variants jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inserted integer;
  v_conflict uuid;
BEGIN
  IF jsonb_typeof(p_variants) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_variants must be a JSON array' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.product_variants (
    id, product_id, size, sku, price, quantity, min_stock, created_at
  )
  SELECT COALESCE(r.id, gen_random_uuid()), r.product_id, r.size, r.sku,
         COALESCE(r.price, 0), COALESCE(r.quantity, 0),
         COALESCE(r.min_stock, 0), COALESCE(r.created_at, now())
    FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  -- Every id the caller named must now exist under the product it named
  -- (rows inserted just above count): this is what makes an id owned by
  -- another product or another shop (invisible to the caller under RLS) fail
  -- instead of being skipped.
  SELECT r.id INTO v_conflict
    FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
   WHERE r.id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.product_variants v
        WHERE v.id = r.id AND v.product_id = r.product_id
     )
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Sync conflict: a variant id is already used by another product or shop. No variants were saved.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  RETURN v_inserted;
END;
$$;

-- Least privilege: only signed-in users call it (the sync route runs it in the
-- caller's own session). service_role is revoked explicitly because new
-- functions in public are granted to it by default privileges, and it would
-- bypass RLS; no service-role caller exists.
REVOKE ALL ON FUNCTION public.create_product_variants(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_product_variants(jsonb) TO authenticated;

-- ─── process_customer_return ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.process_customer_return(
  p_return jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_return_id       uuid;
  v_existing_id     uuid;
  v_claimed_id      uuid;
  v_shop_id         uuid;
  v_customer_id     uuid;
  v_sale_id         uuid;
  v_sale_item_id    uuid;
  v_product_id      uuid;
  v_variant_id      uuid;
  v_room_id         uuid;
  v_quantity        integer;
  v_unit_price      numeric;
  v_refund_amount   numeric;
  v_refund_method   text;
  v_reason          text;
  v_idempotency_key text;
  v_sale_status     text;
  v_si_sale_id      uuid;
  v_si_product_id   uuid;
  v_si_variant_id   uuid;
  v_si_quantity     integer;
  v_si_returned     integer;
  v_prod_room_id    uuid;
  v_target_room_id  uuid;
  v_current_qty     integer;
  v_new_qty         integer;
  v_user_id         uuid;
  v_device_id       text;
  v_now             timestamptz;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_user_id         := auth.uid();
  v_return_id       := COALESCE(NULLIF(p_return->>'id', '')::uuid, gen_random_uuid());
  v_shop_id         := (p_return->>'shop_id')::uuid;
  v_customer_id     := NULLIF(p_return->>'customer_id', '')::uuid;
  v_sale_id         := NULLIF(p_return->>'sale_id', '')::uuid;
  v_sale_item_id    := NULLIF(p_return->>'sale_item_id', '')::uuid;
  v_product_id      := (p_return->>'product_id')::uuid;
  v_variant_id      := NULLIF(p_return->>'variant_id', '')::uuid;
  v_room_id         := NULLIF(p_return->>'room_id', '')::uuid;
  v_quantity        := (p_return->>'quantity')::integer;
  v_unit_price      := COALESCE((p_return->>'unit_price')::numeric, 0);
  v_refund_amount   := COALESCE((p_return->>'refund_amount')::numeric, v_quantity * v_unit_price);
  v_refund_method   := COALESCE(NULLIF(p_return->>'refund_method', ''), 'credit');
  v_reason          := NULLIF(p_return->>'reason', '');
  v_idempotency_key := NULLIF(btrim(COALESCE(p_return->>'idempotency_key', '')), '');
  v_device_id       := COALESCE(p_return->>'device_id', 'server');
  v_now             := now();

  -- Shop authorization
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- Only the SAME shop AND the SAME creator (user_id) is an idempotent
  -- replay. An id or key already used by another shop, or by another member
  -- of this shop, is a conflict, never a success for a return not processed
  -- (every lookup below also matches this shop and creator only).
  IF EXISTS (
    SELECT 1 FROM public.customer_returns
     WHERE id = v_return_id
       AND (shop_id IS DISTINCT FROM v_shop_id OR user_id IS DISTINCT FROM v_user_id)
  ) THEN
    RAISE EXCEPTION 'Sync conflict: this return id is already used by another shop or user. The return was not processed.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;
  IF v_idempotency_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.customer_returns
     WHERE shop_id = v_shop_id
       AND idempotency_key = v_idempotency_key
       AND user_id IS DISTINCT FROM v_user_id
  ) THEN
    RAISE EXCEPTION 'Sync conflict: this return idempotency key is already used by another user. The return was not processed.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Idempotency fast path: an already-processed request returns its ORIGINAL
  -- id before any validation, so offline replays succeed even after the line
  -- was used up or the payload is otherwise no longer acceptable.
  SELECT id INTO v_existing_id
    FROM public.customer_returns
   WHERE id = v_return_id AND shop_id = v_shop_id AND user_id = v_user_id;
  IF FOUND THEN
    RETURN v_existing_id;
  END IF;

  IF v_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing_id
      FROM public.customer_returns
     WHERE shop_id = v_shop_id AND idempotency_key = v_idempotency_key
       AND user_id = v_user_id
     LIMIT 1;
    IF FOUND THEN
      RETURN v_existing_id;
    END IF;
  END IF;

  IF v_quantity IS NULL OR v_quantity <= 0 THEN
    RAISE EXCEPTION 'Return quantity must be greater than zero' USING ERRCODE = '22023';
  END IF;

  -- Refunds must be tied to the sale line being returned.
  IF v_sale_id IS NULL OR v_sale_item_id IS NULL THEN
    RAISE EXCEPTION 'Invalid return: select the sale and the sale item being returned' USING ERRCODE = '22023';
  END IF;

  -- Lock 1: the sale. Serializes every return and void of this sale.
  SELECT status INTO v_sale_status
    FROM public.sales
   WHERE id = v_sale_id AND shop_id = v_shop_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sale does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Idempotency re-check under the lock: a duplicate that raced the original
  -- past the fast path sees the committed row now and returns its id.
  SELECT id INTO v_existing_id
    FROM public.customer_returns
   WHERE user_id = v_user_id
     AND ((id = v_return_id AND shop_id = v_shop_id)
      OR (v_idempotency_key IS NOT NULL
          AND shop_id = v_shop_id
          AND idempotency_key = v_idempotency_key))
   LIMIT 1;
  IF FOUND THEN
    RETURN v_existing_id;
  END IF;

  IF v_sale_status = 'voided' THEN
    RAISE EXCEPTION 'Invalid return: this sale has been voided' USING ERRCODE = '22023';
  END IF;

  -- Lock 2: the sale line. Must belong to this sale and match the product.
  SELECT sale_id, product_id, variant_id, quantity, returned_quantity
    INTO v_si_sale_id, v_si_product_id, v_si_variant_id, v_si_quantity, v_si_returned
    FROM public.sale_items
   WHERE id = v_sale_item_id
   FOR UPDATE;

  IF NOT FOUND OR v_si_sale_id <> v_sale_id THEN
    RAISE EXCEPTION 'Sale item does not belong to the selected sale' USING ERRCODE = '22023';
  END IF;

  IF v_si_product_id IS DISTINCT FROM v_product_id
     OR v_si_variant_id IS DISTINCT FROM v_variant_id THEN
    RAISE EXCEPTION 'Returned product does not match the sale item' USING ERRCODE = '22023';
  END IF;

  IF v_si_returned + v_quantity > v_si_quantity THEN
    RAISE EXCEPTION 'Invalid return: only % of % units are still returnable',
      GREATEST(v_si_quantity - v_si_returned, 0), v_si_quantity
      USING ERRCODE = '22023';
  END IF;

  -- Lock 3: the product (must belong to this shop).
  SELECT room_id, quantity INTO v_prod_room_id, v_current_qty
    FROM public.products
   WHERE id = v_product_id AND shop_id = v_shop_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product % not found in this shop', v_product_id USING ERRCODE = 'P0002';
  END IF;

  -- Lock 4: the variant (must belong to the product); variant products need one.
  IF v_variant_id IS NOT NULL THEN
    SELECT quantity INTO v_current_qty
      FROM public.product_variants
     WHERE id = v_variant_id AND product_id = v_product_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant % not found for product %', v_variant_id, v_product_id USING ERRCODE = 'P0002';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = v_product_id) THEN
    RAISE EXCEPTION 'Choose which variant is being returned' USING ERRCODE = '22023';
  END IF;

  -- Location must belong to this shop.
  IF v_room_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rooms WHERE id = v_room_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Selected location does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Customer must belong to this shop.
  IF v_customer_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers WHERE id = v_customer_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  v_target_room_id := COALESCE(v_room_id, v_prod_room_id);
  v_new_qty := v_current_qty + v_quantity;

  -- Claim the return id (exactly-once gate; covers PK and idempotency index).
  INSERT INTO public.customer_returns (
    id, shop_id, customer_id, sale_id, sale_item_id, product_id, variant_id,
    room_id, quantity, unit_price, refund_amount, refund_method, reason,
    user_id, created_at, metadata, idempotency_key
  ) VALUES (
    v_return_id, v_shop_id, v_customer_id, v_sale_id, v_sale_item_id, v_product_id, v_variant_id,
    v_target_room_id, v_quantity, v_unit_price, v_refund_amount, v_refund_method, v_reason,
    v_user_id, v_now,
    jsonb_build_object(
      'recorded_by', v_user_id,
      'device_id', v_device_id
    ),
    v_idempotency_key
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_claimed_id;

  IF v_claimed_id IS NULL THEN
    -- Lost the claim: only a row of THIS shop AND creator is an idempotent
    -- success (a concurrent claim by anyone else is a conflict).
    SELECT id INTO v_existing_id
      FROM public.customer_returns
     WHERE user_id = v_user_id
       AND ((id = v_return_id AND shop_id = v_shop_id)
        OR (v_idempotency_key IS NOT NULL
            AND shop_id = v_shop_id
            AND idempotency_key = v_idempotency_key))
     LIMIT 1;
    IF v_existing_id IS NULL THEN
      RAISE EXCEPTION 'Sync conflict: this return id or idempotency key is already used by another shop or user. The return was not processed.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    RETURN v_existing_id;
  END IF;

  -- Counter, atomically with the return row (same transaction). The guard is
  -- redundant under the sale-item lock; chk_sale_items_returned_quantity is the
  -- final backstop for any other writer.
  UPDATE public.sale_items
     SET returned_quantity = returned_quantity + v_quantity
   WHERE id = v_sale_item_id
     AND returned_quantity + v_quantity <= quantity;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid return: only % of % units are still returnable',
      GREATEST(v_si_quantity - v_si_returned, 0), v_si_quantity
      USING ERRCODE = '22023';
  END IF;

  -- Suspend totals->levels triggers while the exact room is adjusted (see
  -- 20261107140000); leave them on when there is no target room.
  IF v_target_room_id IS NOT NULL THEN
    PERFORM set_config('app.skip_level_sync', 'on', true);
  ELSE
    PERFORM set_config('app.skip_level_sync', 'off', true);
  END IF;

  IF v_variant_id IS NOT NULL THEN
    UPDATE public.product_variants
       SET quantity = v_new_qty
     WHERE id = v_variant_id;
  ELSE
    UPDATE public.products
       SET quantity = v_new_qty, updated_at = v_now
     WHERE id = v_product_id;
  END IF;

  IF v_target_room_id IS NOT NULL THEN
    PERFORM public.adjust_inventory_level(v_shop_id, v_target_room_id, v_product_id, v_variant_id, v_quantity);
  END IF;
  PERFORM set_config('app.skip_level_sync', 'off', true);

  INSERT INTO public.stock_movements (
    shop_id, product_id, variant_id, type, delta, snapshot_qty,
    device_id, reason, user_id, synced, created_at
  ) VALUES (
    v_shop_id, v_product_id, v_variant_id, 'IN', v_quantity,
    v_new_qty,
    v_device_id, 'adjustment', v_user_id, true, v_now
  );

  INSERT INTO public.inventory_movements (
    shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after, from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at, reason,
    metadata, idempotency_key
  ) VALUES (
    v_shop_id, v_product_id, v_variant_id, 'RETURN', v_quantity,
    v_current_qty, v_new_qty,
    NULL, v_target_room_id,
    v_return_id, 'customer_return', v_user_id, v_now,
    COALESCE(v_reason, 'Customer product return'),
    jsonb_build_object(
      'sale_id', v_sale_id,
      'sale_item_id', v_sale_item_id,
      'customer_id', v_customer_id,
      'refund_amount', v_refund_amount,
      'refund_method', v_refund_method,
      'unit_price', v_unit_price,
      'reason', v_reason
    ),
    'return:' || v_return_id::text
  )
  ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  IF v_customer_id IS NOT NULL AND v_refund_amount > 0 AND v_refund_method = 'credit' THEN
    UPDATE public.customers
       SET balance = balance + v_refund_amount, updated_at = v_now
     WHERE id = v_customer_id AND shop_id = v_shop_id;
  END IF;

  RETURN v_return_id;
END;
$$;

COMMIT;
