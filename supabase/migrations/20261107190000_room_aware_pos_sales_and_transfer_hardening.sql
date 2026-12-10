-- ==============================================================================
-- 20261107190000_room_aware_pos_sales_and_transfer_hardening.sql
--
-- Targeted non-destructive migration for same-shop room-aware POS sales,
-- room-aware sale voiding, same-shop transfer previews, and transfer_stock
-- concurrency/timestamp hardening.
--
-- Security hardening folded in here (this file has not been applied anywhere,
-- and it already owns transfer_stock and the room rules):
--   * transfer_stock authorizes the caller against the SOURCE PRODUCT'S shop
--     BEFORE it reveals or locks anything: a product that does not exist and a
--     product of a shop the caller does not belong to give the same error (no
--     existence / archived-state oracle, no row lock on a foreign product).
--     Source-shop inventory_levels reads are scoped to that shop.
--   * transfer_stock replay is creator-scoped like the Phase 1 / 1b RPCs: an
--     existing transfer id is an idempotent replay ONLY for the same shop AND
--     the same creator; any other owner of the id raises "Sync conflict:"
--     (SQLSTATE 23505), never a success for a transfer that was not made.
--   * manage_product (section 7, prior definition 20261030183000) requires
--     room_id to be a room of the SAME shop on INSERT and UPDATE. Before, a
--     foreign room id was accepted and trg_products_to_levels then wrote an
--     inventory_levels row of this shop into the other shop's room. An INSERT
--     whose product id already belongs to ANOTHER shop now raises
--     "Sync conflict:" (23505) instead of silently reporting success
--     (ON CONFLICT (id) DO NOTHING); a same-shop replay stays an idempotent
--     no-op.
--   * preview_stock_transfer authorizes the caller against the source
--     product's shop before revealing anything (same uniform error as
--     transfer_stock) and scopes its inventory_levels and variant lookups.
--
-- Data protection guarantees:
--   * Zero merges, deletions, or renames of existing products or variants.
--   * Zero changes to historical sales, sale_items, movements, or customers.
--   * Single-product identity preserved for all same-shop room transfers.
--   * Backward-compatible for older clients and queued offline operations.
--
-- Transactional: every statement below is wrapped in a single BEGIN/COMMIT so a
-- failure part-way through rolls back the column, index, and all six function
-- replacements together. No statement here requires running outside a
-- transaction (no CREATE INDEX CONCURRENTLY, no ALTER TYPE ... ADD VALUE, no
-- VACUUM). idx_sale_items_room_id is built non-concurrently on a brand-new,
-- all-NULL column, so its partial index is empty and the build is instant.
--
-- Recovery: forward-fix only (see the PR / audit notes). Do not hand-roll a
-- DROP-based rollback for these RPCs; the prior definitions are recoverable
-- verbatim from the migrations listed next to each section.
-- ==============================================================================

BEGIN;

-- ─── 1. Additive room_id column on sale_items ─────────────────────────────────
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_sale_items_room_id
  ON public.sale_items (room_id)
  WHERE room_id IS NOT NULL;

-- ─── 2. Concurrency-safe adjust_inventory_level helper ────────────────────────
-- Prior definition: 20261004130000_locations_inventory_reconcile.sql (section 4)
-- Uses atomic INSERT ... ON CONFLICT DO UPDATE on uq_inventory_levels_location_item
-- when p_delta > 0 so concurrent creation of a missing destination room row
-- cannot fail with unique_violation (23505).
CREATE OR REPLACE FUNCTION public.adjust_inventory_level(
  p_shop_id    uuid,
  p_room_id    uuid,
  p_product_id uuid,
  p_variant_id uuid,
  p_delta      integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_delta = 0 THEN
    RETURN;
  END IF;

  IF p_delta < 0 THEN
    UPDATE public.inventory_levels
       SET quantity = quantity + p_delta,
           updated_at = now()
     WHERE room_id = p_room_id
       AND product_id = p_product_id
       AND variant_id IS NOT DISTINCT FROM p_variant_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No stock recorded in this location';
    END IF;
  ELSE
    INSERT INTO public.inventory_levels (
      shop_id, room_id, product_id, variant_id, quantity
    )
    VALUES (
      p_shop_id, p_room_id, p_product_id, p_variant_id, p_delta
    )
    ON CONFLICT (room_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
    DO UPDATE SET
      quantity = public.inventory_levels.quantity + EXCLUDED.quantity,
      updated_at = now();
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer) TO service_role;

-- ─── 3. Room-aware, backward-compatible record_sale RPC ───────────────────────
-- Prior definition: 20261008130000_inventory_movements_ledger.sql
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
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_sale_id := (p_sale->>'id')::uuid;
  v_shop_id := (p_sale->>'shop_id')::uuid;
  v_idempotency_key := NULLIF(btrim(COALESCE(p_sale->>'idempotency_key', '')), '');
  v_invoice_number := p_sale->>'invoice_number';
  v_sale_time := COALESCE((p_sale->>'created_at')::timestamptz, now());

  -- Idempotency check 1: UUID
  IF EXISTS (SELECT 1 FROM public.sales WHERE id = v_sale_id) THEN
    RETURN v_sale_id;
  END IF;

  -- Idempotency check 2: idempotency_key
  IF v_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing_sale_id
      FROM public.sales
     WHERE idempotency_key = v_idempotency_key
     LIMIT 1;
    IF FOUND THEN
      RETURN v_existing_sale_id;
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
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

GRANT EXECUTE ON FUNCTION public.record_sale(jsonb, jsonb) TO authenticated, service_role;

-- ─── 4. Room-aware void_sale RPC (restores stock to original sale room) ───────
-- Prior definition: 20261030183000_fix_void_sale_user_role_enum.sql
CREATE OR REPLACE FUNCTION public.void_sale(
  p_sale_id uuid,
  p_shop_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status          text;
  v_item            record;
  v_customer_id     uuid;
  v_total_amount    numeric;
  v_amount_paid     numeric;
  v_debt            numeric;
  v_prev_qty        integer;
  v_prod_room_id    uuid;
  v_restore_room_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = p_shop_id
      AND user_id = auth.uid()
      AND role = 'owner'
  ) THEN
    RAISE EXCEPTION 'Only shop owners can void sales' USING ERRCODE = '42501';
  END IF;

  -- Lock sale row FOR UPDATE before checking status so concurrent void_sale
  -- calls serialize and can never restore stock twice.
  SELECT status, customer_id, total_amount, amount_paid
    INTO v_status, v_customer_id, v_total_amount, v_amount_paid
    FROM public.sales
   WHERE id = p_sale_id AND shop_id = p_shop_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sale not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'Sale is already voided' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.sales
     SET status = 'voided'
   WHERE id = p_sale_id AND shop_id = p_shop_id;

  IF v_customer_id IS NOT NULL THEN
    v_debt := COALESCE(v_total_amount, 0) - COALESCE(v_amount_paid, 0);
    IF v_debt > 0 THEN
      UPDATE public.customers
         SET balance = balance + v_debt,
             updated_at = now()
       WHERE id = v_customer_id AND shop_id = p_shop_id;
    END IF;
  END IF;

  FOR v_item IN (SELECT * FROM public.sale_items WHERE sale_id = p_sale_id ORDER BY id)
  LOOP
    -- Skip stock restoration if product was hard-deleted by owner
    IF v_item.product_id IS NULL THEN
      CONTINUE;
    END IF;

    SELECT room_id, quantity INTO v_prod_room_id, v_prev_qty
      FROM public.products
     WHERE id = v_item.product_id AND shop_id = p_shop_id
     FOR UPDATE;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- Resolve original sale room (fall back to product primary room or an existing level room)
    v_restore_room_id := NULL;
    IF v_item.room_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.rooms WHERE id = v_item.room_id AND shop_id = p_shop_id
    ) THEN
      v_restore_room_id := v_item.room_id;
    ELSIF v_prod_room_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.rooms WHERE id = v_prod_room_id AND shop_id = p_shop_id
    ) THEN
      v_restore_room_id := v_prod_room_id;
    ELSE
      SELECT room_id INTO v_restore_room_id
        FROM public.inventory_levels
       WHERE product_id = v_item.product_id
         AND variant_id IS NOT DISTINCT FROM v_item.variant_id
       ORDER BY quantity DESC, id
       LIMIT 1;
    END IF;

    IF v_item.variant_id IS NOT NULL THEN
      SELECT quantity INTO v_prev_qty
        FROM public.product_variants
       WHERE id = v_item.variant_id AND product_id = v_item.product_id
       FOR UPDATE;

      IF FOUND THEN
        IF v_restore_room_id IS NOT NULL THEN
          PERFORM set_config('app.skip_level_sync', 'on', true);
        ELSE
          PERFORM set_config('app.skip_level_sync', 'off', true);
        END IF;

        UPDATE public.product_variants
           SET quantity = quantity + v_item.quantity
         WHERE id = v_item.variant_id;

        IF v_restore_room_id IS NOT NULL THEN
          PERFORM public.adjust_inventory_level(
            p_shop_id, v_restore_room_id, v_item.product_id, v_item.variant_id, v_item.quantity
          );
          PERFORM set_config('app.skip_level_sync', 'off', true);
        END IF;

        INSERT INTO public.stock_movements (
          shop_id, product_id, variant_id, type, delta, snapshot_qty,
          device_id, reason, user_id, synced
        )
        VALUES (
          p_shop_id, v_item.product_id, v_item.variant_id, 'IN', v_item.quantity,
          v_prev_qty + v_item.quantity,
          'server-void', 'adjustment', auth.uid(), true
        );

        INSERT INTO public.inventory_movements (
          shop_id, product_id, variant_id, movement_type, quantity,
          quantity_before, quantity_after, from_location_id, to_location_id,
          reference_id, reference_type, performed_by, created_at, reason,
          metadata, idempotency_key
        )
        VALUES (
          p_shop_id, v_item.product_id, v_item.variant_id, 'SALE_VOID', v_item.quantity,
          v_prev_qty, v_prev_qty + v_item.quantity,
          NULL, v_restore_room_id,
          p_sale_id, 'sale', auth.uid(), now(),
          'Sale voided (restored stock)',
          jsonb_build_object(
            'sale_id', p_sale_id,
            'sale_item_id', v_item.id,
            'unit_price', v_item.unit_price,
            'restored_room_id', v_restore_room_id
          ),
          'void:' || p_sale_id::text || ':' || v_item.id::text
        )
        ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
      END IF;
    ELSE
      IF v_restore_room_id IS NOT NULL THEN
        PERFORM set_config('app.skip_level_sync', 'on', true);
      ELSE
        PERFORM set_config('app.skip_level_sync', 'off', true);
      END IF;

      UPDATE public.products
         SET quantity = quantity + v_item.quantity,
             updated_at = now()
       WHERE id = v_item.product_id AND shop_id = p_shop_id;

      IF v_restore_room_id IS NOT NULL THEN
        PERFORM public.adjust_inventory_level(
          p_shop_id, v_restore_room_id, v_item.product_id, NULL, v_item.quantity
        );
        PERFORM set_config('app.skip_level_sync', 'off', true);
      END IF;

      INSERT INTO public.stock_movements (
        shop_id, product_id, type, delta, snapshot_qty,
        device_id, reason, user_id, synced
      )
      VALUES (
        p_shop_id, v_item.product_id, 'IN', v_item.quantity,
        v_prev_qty + v_item.quantity,
        'server-void', 'adjustment', auth.uid(), true
      );

      INSERT INTO public.inventory_movements (
        shop_id, product_id, variant_id, movement_type, quantity,
        quantity_before, quantity_after, from_location_id, to_location_id,
        reference_id, reference_type, performed_by, created_at, reason,
        metadata, idempotency_key
      )
      VALUES (
        p_shop_id, v_item.product_id, NULL, 'SALE_VOID', v_item.quantity,
        v_prev_qty, v_prev_qty + v_item.quantity,
        NULL, v_restore_room_id,
        p_sale_id, 'sale', auth.uid(), now(),
        'Sale voided (restored stock)',
        jsonb_build_object(
          'sale_id', p_sale_id,
          'sale_item_id', v_item.id,
          'unit_price', v_item.unit_price,
          'restored_room_id', v_restore_room_id
        ),
        'void:' || p_sale_id::text || ':' || v_item.id::text
      )
      ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
    END IF;
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION public.void_sale(uuid, uuid) TO authenticated, service_role;

-- ─── 5. Same-shop-aware preview_stock_transfer RPC ────────────────────────────
-- Prior definition: 20261004130000_locations_inventory_reconcile.sql
CREATE OR REPLACE FUNCTION public.preview_stock_transfer(
  p_source_product_id uuid,
  p_variant_id        uuid,
  p_from_room_id      uuid,
  p_dest_shop_id      uuid,
  p_dest_room_id      uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user                   uuid := auth.uid();
  v_shop                   uuid;
  v_room                   uuid;
  v_sku                    text;
  v_size                   text;
  v_available              integer;
  v_dest_available         integer := 0;
  v_dest_product           uuid;
  v_dest_variant           uuid;
  v_conflict               boolean := false;
  v_dest_room_sku_prod_id  uuid;
  v_dest_room_sku_name     text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  -- Authorization FIRST (same rule as transfer_stock): the caller must be a
  -- member of the shop that owns the source product before anything about the
  -- product is revealed. A missing product and a foreign product give the
  -- same error, so a product id is not an existence oracle.
  SELECT p.shop_id, p.room_id, p.sku
    INTO v_shop, v_room, v_sku
    FROM public.products p
   WHERE p.id = p_source_product_id
     AND EXISTS (
       SELECT 1 FROM public.shop_members m
        WHERE m.shop_id = p.shop_id AND m.user_id = v_user
     );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source product not found';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = p_dest_shop_id AND user_id = v_user) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  v_room := COALESCE(p_from_room_id, v_room);

  SELECT quantity INTO v_available
    FROM public.inventory_levels
   WHERE shop_id = v_shop
     AND room_id = v_room
     AND product_id = p_source_product_id
     AND variant_id IS NOT DISTINCT FROM p_variant_id;

  IF v_shop = p_dest_shop_id THEN
    SELECT COALESCE(quantity, 0) INTO v_dest_available
      FROM public.inventory_levels
     WHERE shop_id = v_shop
       AND room_id = p_dest_room_id
       AND product_id = p_source_product_id
       AND variant_id IS NOT DISTINCT FROM p_variant_id;

    -- Non-blocking warning if another active product row in the same shop
    -- already uses the same non-empty SKU in the destination room.
    IF NULLIF(btrim(COALESCE(v_sku, '')), '') IS NOT NULL THEN
      SELECT id, name
        INTO v_dest_room_sku_prod_id, v_dest_room_sku_name
        FROM public.products
       WHERE shop_id = v_shop
         AND room_id = p_dest_room_id
         AND sku = v_sku
         AND id <> p_source_product_id
         AND COALESCE(is_archived, false) = false
       LIMIT 1;
    END IF;
  ELSE
    SELECT id INTO v_dest_product
      FROM public.products
     WHERE shop_id = p_dest_shop_id AND sku = v_sku;

    IF v_dest_product IS NOT NULL THEN
      IF p_variant_id IS NOT NULL THEN
        SELECT size INTO v_size
          FROM public.product_variants
         WHERE id = p_variant_id AND product_id = p_source_product_id;
        SELECT id INTO v_dest_variant
          FROM public.product_variants
         WHERE product_id = v_dest_product AND size = v_size;
      END IF;
      v_conflict := (p_variant_id IS NOT NULL) <> EXISTS (
        SELECT 1 FROM public.product_variants WHERE product_id = v_dest_product
      );

      IF NOT v_conflict AND (p_variant_id IS NULL OR v_dest_variant IS NOT NULL) THEN
        SELECT COALESCE(quantity, 0) INTO v_dest_available
          FROM public.inventory_levels
         WHERE shop_id = p_dest_shop_id
           AND room_id = p_dest_room_id
           AND product_id = v_dest_product
           AND variant_id IS NOT DISTINCT FROM v_dest_variant;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'available',                  COALESCE(v_available, 0),
    'dest_available',             COALESCE(v_dest_available, 0),
    'same_shop',                  v_shop = p_dest_shop_id,
    'same_location',              v_shop = p_dest_shop_id AND v_room = p_dest_room_id,
    'dest_product_exists',        v_dest_product IS NOT NULL,
    'dest_variant_exists',        v_dest_variant IS NOT NULL,
    'dest_structure_conflict',    v_conflict,
    'dest_room_sku_exists',       v_dest_room_sku_prod_id IS NOT NULL,
    'dest_room_sku_product_name', v_dest_room_sku_name
  );
END $$;

REVOKE ALL ON FUNCTION public.preview_stock_transfer(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_stock_transfer(uuid, uuid, uuid, uuid, uuid) TO authenticated, service_role;

-- ─── 6. Hardened transfer_stock RPC (preserves single-product model) ──────────
-- Prior definition: 20261008130000_inventory_movements_ledger.sql
CREATE OR REPLACE FUNCTION public.transfer_stock(
  p_transfer_id       uuid,
  p_source_product_id uuid,
  p_variant_id        uuid,
  p_from_room_id      uuid,
  p_dest_shop_id      uuid,
  p_dest_room_id      uuid,
  p_quantity          integer,
  p_reason            text DEFAULT NULL,
  p_transfer_date     timestamptz DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user           uuid := auth.uid();
  v_reason         text;
  v_date           timestamptz := COALESCE(p_transfer_date, now());
  v_now            timestamptz := now();
  v_existing_shop  uuid;
  v_existing_user  uuid;
  v_result         uuid;

  v_src_shop       uuid;
  v_src_room       uuid;
  v_sku            text;
  v_name           text;
  v_category       text;
  v_min_stock      integer;
  v_price          numeric(12,2);
  v_size           text;
  v_prod_qty       integer;
  v_is_archived    boolean;
  v_has_variants   boolean;

  v_var_size       text;
  v_var_sku        text;
  v_var_price      numeric(12,2);
  v_var_min        integer;
  v_var_qty        integer;

  v_src_shop_name  text;
  v_dst_shop_name  text;
  v_src_room_name  text;
  v_dst_room_name  text;

  v_level_qty      integer;
  v_dest_level_qty integer;
  v_dest_product   uuid;
  v_dest_variant   uuid;
  v_dest_qty       integer;
  v_src_after      integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF p_transfer_id IS NULL THEN
    RAISE EXCEPTION 'A transfer id is required';
  END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Transfer quantity must be greater than 0';
  END IF;

  v_reason := COALESCE(NULLIF(btrim(p_reason), ''), 'Stock transfer');
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Reason is too long (max 500 characters)';
  END IF;

  -- Authorization FIRST. The source shop is the shop that owns the source
  -- product, and the caller must belong to it before anything about the
  -- product or the transfer id is revealed or locked: a product that does not
  -- exist and a product of a shop the caller is not a member of give the same
  -- error (no existence / archived-state oracle, no lock on a foreign row).
  SELECT p.shop_id INTO v_src_shop
    FROM public.products p
   WHERE p.id = p_source_product_id
     AND EXISTS (
       SELECT 1 FROM public.shop_members m
        WHERE m.shop_id = p.shop_id AND m.user_id = v_user
     );
  IF NOT FOUND THEN
    -- The product may have been deleted after this caller's own transfer was
    -- applied: that transfer's creator can still replay it.
    SELECT st.from_shop_id INTO v_existing_shop
      FROM public.stock_transfers st
     WHERE st.id = p_transfer_id
       AND st.user_id = v_user
       AND EXISTS (
         SELECT 1 FROM public.shop_members m
          WHERE m.shop_id = st.from_shop_id AND m.user_id = v_user
       );
    IF FOUND THEN
      SELECT COALESCE(dest_product_id, product_id) INTO v_result
        FROM public.stock_transfer_items
       WHERE transfer_id = p_transfer_id
       LIMIT 1;
      RETURN v_result;
    END IF;
    RAISE EXCEPTION 'Source product not found';
  END IF;

  -- Idempotent fast-path check before locking. Only the SAME shop AND the SAME
  -- creator is a replay; any other owner of the id (another shop, or another
  -- member of this shop) is a conflict, never a success for a transfer that
  -- was not made. The client treats "conflict" as a permanent, visible failure.
  SELECT from_shop_id, user_id INTO v_existing_shop, v_existing_user
    FROM public.stock_transfers
   WHERE id = p_transfer_id;
  IF FOUND THEN
    IF v_existing_shop = v_src_shop AND v_existing_user = v_user THEN
      SELECT COALESCE(dest_product_id, product_id) INTO v_result
        FROM public.stock_transfer_items
       WHERE transfer_id = p_transfer_id
       LIMIT 1;
      RETURN v_result;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this transfer id is already used by another shop or user. The transfer was not made.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Lock source product row (the shop was authorized above; scope to it)
  SELECT shop_id, room_id, sku, name, category, min_stock, price, size, quantity, COALESCE(is_archived, false)
    INTO v_src_shop, v_src_room, v_sku, v_name, v_category, v_min_stock, v_price, v_size, v_prod_qty, v_is_archived
    FROM public.products
   WHERE id = p_source_product_id
     AND shop_id = v_src_shop
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source product not found';
  END IF;

  IF v_is_archived THEN
    RAISE EXCEPTION 'Cannot transfer an archived product';
  END IF;

  -- Re-check idempotency after acquiring source product lock so racing identical
  -- retries return idempotently instead of failing on stock_transfers_pkey.
  IF EXISTS (SELECT 1 FROM public.stock_transfers WHERE id = p_transfer_id) THEN
    SELECT from_shop_id, user_id INTO v_existing_shop, v_existing_user
      FROM public.stock_transfers
     WHERE id = p_transfer_id;
    IF v_existing_shop = v_src_shop AND v_existing_user = v_user THEN
      SELECT COALESCE(dest_product_id, product_id) INTO v_result
        FROM public.stock_transfer_items
       WHERE transfer_id = p_transfer_id
       LIMIT 1;
      RETURN v_result;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this transfer id is already used by another shop or user. The transfer was not made.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Re-verified under the lock (membership could have been revoked meanwhile).
  IF NOT EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = v_src_shop AND user_id = v_user) THEN
    RAISE EXCEPTION 'Not authorized for source shop' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = p_dest_shop_id AND user_id = v_user) THEN
    RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
  END IF;

  v_src_room := COALESCE(p_from_room_id, v_src_room);
  IF v_src_room IS NULL THEN
    RAISE EXCEPTION 'Choose the location to transfer from';
  END IF;
  SELECT name INTO v_src_room_name FROM public.rooms WHERE id = v_src_room AND shop_id = v_src_shop;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source location does not belong to the source shop';
  END IF;
  SELECT name INTO v_dst_room_name FROM public.rooms WHERE id = p_dest_room_id AND shop_id = p_dest_shop_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Destination location does not belong to the destination shop';
  END IF;

  IF v_src_shop = p_dest_shop_id AND v_src_room = p_dest_room_id THEN
    RAISE EXCEPTION 'Source and destination location are the same';
  END IF;

  SELECT name INTO v_src_shop_name FROM public.shops WHERE id = v_src_shop;
  SELECT name INTO v_dst_shop_name FROM public.shops WHERE id = p_dest_shop_id;

  v_has_variants := EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = p_source_product_id);

  IF p_variant_id IS NOT NULL THEN
    SELECT size, sku, price, min_stock, quantity
      INTO v_var_size, v_var_sku, v_var_price, v_var_min, v_var_qty
      FROM public.product_variants
     WHERE id = p_variant_id AND product_id = p_source_product_id
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant not found for this product';
    END IF;
  ELSIF v_has_variants THEN
    RAISE EXCEPTION 'Choose which variant to transfer';
  END IF;

  IF v_src_shop = p_dest_shop_id THEN
    -- ── Same-shop location transfer ──────────────────────────────────────────
    -- 1. Concurrency-safe upsert of a 0-qty destination row if missing so both
    --    rooms exist before deterministic lock acquisition. (Rolled back automatically
    --    if source stock validation below raises an exception.)
    INSERT INTO public.inventory_levels (shop_id, room_id, product_id, variant_id, quantity)
    VALUES (v_src_shop, p_dest_room_id, p_source_product_id, p_variant_id, 0)
    ON CONFLICT (room_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
    DO NOTHING;

    -- 2. Lock source and destination inventory_levels rows in deterministic
    --    room_id UUID order to prevent AB-BA deadlocks on simultaneous A<->B moves.
    PERFORM 1
      FROM public.inventory_levels
     WHERE product_id = p_source_product_id
       AND variant_id IS NOT DISTINCT FROM p_variant_id
       AND shop_id = v_src_shop
       AND room_id IN (v_src_room, p_dest_room_id)
     ORDER BY room_id
     FOR UPDATE;

    -- 3. Read both balances under lock
    SELECT quantity INTO v_level_qty
      FROM public.inventory_levels
     WHERE shop_id = v_src_shop
       AND room_id = v_src_room
       AND product_id = p_source_product_id
       AND variant_id IS NOT DISTINCT FROM p_variant_id;

    IF v_level_qty IS NULL OR v_level_qty < p_quantity THEN
      RAISE EXCEPTION 'Insufficient stock in "%" (available: %)', v_src_room_name, COALESCE(v_level_qty, 0);
    END IF;

    SELECT COALESCE(quantity, 0) INTO v_dest_level_qty
      FROM public.inventory_levels
     WHERE shop_id = v_src_shop
       AND room_id = p_dest_room_id
       AND product_id = p_source_product_id
       AND variant_id IS NOT DISTINCT FROM p_variant_id;
    v_dest_level_qty := COALESCE(v_dest_level_qty, 0);

    INSERT INTO public.stock_transfers (
      id, from_shop_id, to_shop_id, from_room_id, to_room_id, user_id, reason, transfer_date,
      from_shop_name, to_shop_name, from_room_name, to_room_name
    ) VALUES (
      p_transfer_id, v_src_shop, p_dest_shop_id, v_src_room, p_dest_room_id, v_user, v_reason, v_date,
      v_src_shop_name, v_dst_shop_name, v_src_room_name, v_dst_room_name
    );

    PERFORM public.adjust_inventory_level(v_src_shop, v_src_room,     p_source_product_id, p_variant_id, -p_quantity);
    PERFORM public.adjust_inventory_level(v_src_shop, p_dest_room_id, p_source_product_id, p_variant_id,  p_quantity);

    INSERT INTO public.stock_transfer_items (
      transfer_id, product_id, variant_id, dest_product_id, dest_variant_id,
      quantity, product_name, variant_size, sku
    ) VALUES (
      p_transfer_id, p_source_product_id, p_variant_id, p_source_product_id, p_variant_id,
      p_quantity, v_name, v_var_size, COALESCE(v_var_sku, v_sku)
    );

    -- Paired record 1: TRANSFER_OUT (uses v_now for immutable ledger created_at)
    INSERT INTO public.inventory_movements (
      shop_id, product_id, variant_id, movement_type, quantity,
      quantity_before, quantity_after, from_location_id, to_location_id,
      reference_id, reference_type, performed_by, created_at, reason,
      metadata, idempotency_key
    ) VALUES (
      v_src_shop, p_source_product_id, p_variant_id, 'TRANSFER_OUT', -p_quantity,
      v_level_qty, v_level_qty - p_quantity,
      v_src_room, p_dest_room_id,
      p_transfer_id, 'transfer', v_user, v_now, v_reason,
      jsonb_build_object(
        'transfer_id', p_transfer_id,
        'transfer_date', v_date,
        'from_room_name', v_src_room_name,
        'to_room_name', v_dst_room_name,
        'same_shop', true
      ),
      'transfer_out:' || p_transfer_id::text
    ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    -- Paired record 2: TRANSFER_IN (uses v_now for immutable ledger created_at)
    INSERT INTO public.inventory_movements (
      shop_id, product_id, variant_id, movement_type, quantity,
      quantity_before, quantity_after, from_location_id, to_location_id,
      reference_id, reference_type, performed_by, created_at, reason,
      metadata, idempotency_key
    ) VALUES (
      v_src_shop, p_source_product_id, p_variant_id, 'TRANSFER_IN', p_quantity,
      v_dest_level_qty, v_dest_level_qty + p_quantity,
      v_src_room, p_dest_room_id,
      p_transfer_id, 'transfer', v_user, v_now, v_reason,
      jsonb_build_object(
        'transfer_id', p_transfer_id,
        'transfer_date', v_date,
        'from_room_name', v_src_room_name,
        'to_room_name', v_dst_room_name,
        'same_shop', true
      ),
      'transfer_in:' || p_transfer_id::text
    ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    RETURN p_source_product_id;
  END IF;

  -- ── Inter-shop transfer (preserved behavior) ───────────────────────────────
  SELECT quantity INTO v_level_qty
    FROM public.inventory_levels
   WHERE shop_id = v_src_shop
     AND room_id = v_src_room
     AND product_id = p_source_product_id
     AND variant_id IS NOT DISTINCT FROM p_variant_id
   FOR UPDATE;
  IF v_level_qty IS NULL OR v_level_qty < p_quantity THEN
    RAISE EXCEPTION 'Insufficient stock in "%" (available: %)', v_src_room_name, COALESCE(v_level_qty, 0);
  END IF;

  INSERT INTO public.stock_transfers (
    id, from_shop_id, to_shop_id, from_room_id, to_room_id, user_id, reason, transfer_date,
    from_shop_name, to_shop_name, from_room_name, to_room_name
  ) VALUES (
    p_transfer_id, v_src_shop, p_dest_shop_id, v_src_room, p_dest_room_id, v_user, v_reason, v_date,
    v_src_shop_name, v_dst_shop_name, v_src_room_name, v_dst_room_name
  );

  PERFORM set_config('app.skip_level_sync', 'on', true);

  SELECT id INTO v_dest_product FROM public.products
   WHERE shop_id = p_dest_shop_id AND sku = v_sku FOR UPDATE;

  IF v_dest_product IS NULL THEN
    INSERT INTO public.products (shop_id, room_id, name, sku, category, quantity, min_stock, price, size)
    VALUES (p_dest_shop_id, p_dest_room_id, v_name, v_sku, v_category, 0, v_min_stock, v_price, v_size)
    RETURNING id INTO v_dest_product;
  ELSIF (p_variant_id IS NOT NULL) <> EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = v_dest_product) THEN
    RAISE EXCEPTION 'Product "%" exists in the destination shop with a different size/variant setup', v_name;
  END IF;

  IF p_variant_id IS NOT NULL THEN
    UPDATE public.product_variants SET quantity = quantity - p_quantity WHERE id = p_variant_id;
    v_src_after := v_var_qty - p_quantity;

    SELECT id, quantity INTO v_dest_variant, v_dest_qty FROM public.product_variants
     WHERE product_id = v_dest_product AND size = v_var_size FOR UPDATE;
    IF v_dest_variant IS NULL THEN
      INSERT INTO public.product_variants (product_id, size, sku, price, quantity, min_stock)
      VALUES (v_dest_product, v_var_size, v_var_sku, v_var_price, 0, v_var_min)
      RETURNING id INTO v_dest_variant;
      v_dest_qty := 0;
    END IF;
    UPDATE public.product_variants SET quantity = quantity + p_quantity WHERE id = v_dest_variant;
  ELSE
    UPDATE public.products SET quantity = quantity - p_quantity, updated_at = now() WHERE id = p_source_product_id;
    v_src_after := v_prod_qty - p_quantity;

    SELECT quantity INTO v_dest_qty FROM public.products WHERE id = v_dest_product;
    UPDATE public.products SET quantity = quantity + p_quantity, updated_at = now() WHERE id = v_dest_product;
  END IF;

  PERFORM public.adjust_inventory_level(v_src_shop,     v_src_room,     p_source_product_id, p_variant_id, -p_quantity);
  PERFORM public.adjust_inventory_level(p_dest_shop_id, p_dest_room_id, v_dest_product,      v_dest_variant, p_quantity);

  -- Legacy stock movements
  INSERT INTO public.stock_movements (shop_id, product_id, variant_id, type, delta, snapshot_qty, device_id, reason, user_id, synced, created_at)
  VALUES (v_src_shop, p_source_product_id, p_variant_id, 'OUT', p_quantity, v_src_after,
          'transfer_to:' || p_dest_shop_id || ':' || p_dest_room_id, 'transfer', v_user, true, v_date);
  INSERT INTO public.stock_movements (shop_id, product_id, variant_id, type, delta, snapshot_qty, device_id, reason, user_id, synced, created_at)
  VALUES (p_dest_shop_id, v_dest_product, v_dest_variant, 'IN', p_quantity, COALESCE(v_dest_qty, 0) + p_quantity,
          'transfer_from:' || v_src_shop || ':' || v_src_room, 'transfer', v_user, true, v_date);

  -- Paired ledger record 1: TRANSFER_OUT in Source Shop
  INSERT INTO public.inventory_movements (
    shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after, from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at, reason,
    metadata, idempotency_key
  ) VALUES (
    v_src_shop, p_source_product_id, p_variant_id, 'TRANSFER_OUT', -p_quantity,
    v_level_qty, v_level_qty - p_quantity,
    v_src_room, p_dest_room_id,
    p_transfer_id, 'transfer', v_user, v_now, v_reason,
    jsonb_build_object(
      'transfer_id', p_transfer_id,
      'transfer_date', v_date,
      'from_shop_name', v_src_shop_name,
      'dest_shop_name', v_dst_shop_name,
      'from_room_name', v_src_room_name,
      'to_room_name', v_dst_room_name
    ),
    'transfer_out:' || p_transfer_id::text
  ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  -- Paired ledger record 2: TRANSFER_IN in Destination Shop
  INSERT INTO public.inventory_movements (
    shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after, from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at, reason,
    metadata, idempotency_key
  ) VALUES (
    p_dest_shop_id, v_dest_product, v_dest_variant, 'TRANSFER_IN', p_quantity,
    COALESCE(v_dest_qty, 0), COALESCE(v_dest_qty, 0) + p_quantity,
    v_src_room, p_dest_room_id,
    p_transfer_id, 'transfer', v_user, v_now, v_reason,
    jsonb_build_object(
      'transfer_id', p_transfer_id,
      'transfer_date', v_date,
      'from_shop_name', v_src_shop_name,
      'dest_shop_name', v_dst_shop_name,
      'from_room_name', v_src_room_name,
      'to_room_name', v_dst_room_name
    ),
    'transfer_in:' || p_transfer_id::text
  ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  INSERT INTO public.stock_transfer_items (
    transfer_id, product_id, variant_id, dest_product_id, dest_variant_id,
    quantity, product_name, variant_size, sku
  ) VALUES (
    p_transfer_id, p_source_product_id, p_variant_id, v_dest_product, v_dest_variant,
    p_quantity, v_name, v_var_size, COALESCE(v_var_sku, v_sku)
  );

  INSERT INTO public.shop_notifications (shop_id, title, message)
  VALUES (
    p_dest_shop_id,
    'Incoming Transfer',
    'Received ' || p_quantity || ' units of ' || v_name
      || CASE WHEN COALESCE(v_var_size, '') <> '' THEN ' (Size: ' || v_var_size || ')' ELSE '' END
      || CASE WHEN COALESCE(v_var_sku, v_sku, '') <> '' THEN ' [SKU: ' || COALESCE(v_var_sku, v_sku) || ']' ELSE '' END
      || ' from ' || v_src_shop_name || ' (' || v_src_room_name || ') into ' || v_dst_room_name
      || '. New stock: ' || (COALESCE(v_dest_qty, 0) + p_quantity)
  );

  PERFORM set_config('app.skip_level_sync', 'off', true);
  RETURN v_dest_product;
END $$;

REVOKE ALL ON FUNCTION public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) TO authenticated, service_role;

-- ─── 7. manage_product: room_id must belong to the same shop ──────────────────
-- Prior definition: 20261030183000_fix_void_sale_user_role_enum.sql (verbatim
-- except for v_room_id and the room check). Grants are unchanged
-- (CREATE OR REPLACE keeps them). Requires 20261030183000 to have run first,
-- which its timestamp guarantees.
CREATE OR REPLACE FUNCTION public.manage_product(
  p_op text, -- 'INSERT' | 'UPDATE' | 'DELETE' | 'ARCHIVE' | 'RESTORE'
  p_product jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_product_id      uuid;
  v_shop_id         uuid;
  v_caller_is_admin boolean := false;
  v_caller_is_owner boolean := false;
  v_prod_name       text;
  v_prod_sku        text;
  v_room_id         uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_product_id := (p_product->>'id')::uuid;
  v_shop_id    := (p_product->>'shop_id')::uuid;

  IF v_product_id IS NULL OR v_shop_id IS NULL THEN
    RAISE EXCEPTION 'Missing product id or shop_id' USING ERRCODE = '22000';
  END IF;

  -- Check if caller is super admin
  SELECT COALESCE(is_admin, false) INTO v_caller_is_admin
  FROM public.profiles
  WHERE id = auth.uid();

  -- Check if caller is owner in shop_members
  SELECT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid() AND role = 'owner'
  ) INTO v_caller_is_owner;

  -- Ensure caller is member of this shop or admin
  IF NOT v_caller_is_admin AND NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  -- The location, when given, must be a room of THIS shop (and not a room of
  -- another shop: trg_products_to_levels would otherwise write an
  -- inventory_levels row of this shop into that room). Same error whether the
  -- room does not exist or belongs to another shop.
  IF p_op IN ('INSERT', 'UPDATE') THEN
    v_room_id := (p_product->>'room_id')::uuid;
    IF v_room_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.rooms
      WHERE id = v_room_id AND shop_id = v_shop_id
    ) THEN
      RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_op = 'INSERT' THEN
    -- ON CONFLICT (id) DO NOTHING below makes a replay idempotent, but an id
    -- that already belongs to ANOTHER shop must never report success for a
    -- product that was not saved.
    IF EXISTS (
      SELECT 1 FROM public.products
      WHERE id = v_product_id AND shop_id IS DISTINCT FROM v_shop_id
    ) THEN
      RAISE EXCEPTION 'Sync conflict: this product id is already used by another shop. The product was not saved.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;

    INSERT INTO public.products (
      id, shop_id, room_id, name, sku, category, quantity, min_stock, price, size, is_archived
    )
    VALUES (
      v_product_id, v_shop_id, v_room_id,
      p_product->>'name', p_product->>'sku', p_product->>'category',
      COALESCE((p_product->>'quantity')::integer, 0),
      COALESCE((p_product->>'min_stock')::integer, 5),
      COALESCE((p_product->>'price')::numeric, 0),
      p_product->>'size',
      false
    )
    ON CONFLICT (id) DO NOTHING;

  ELSIF p_op = 'UPDATE' THEN
    UPDATE public.products
    SET
      room_id = COALESCE(v_room_id, room_id),
      name = COALESCE(p_product->>'name', name),
      sku = COALESCE(p_product->>'sku', sku),
      category = COALESCE(p_product->>'category', category),
      min_stock = COALESCE((p_product->>'min_stock')::integer, min_stock),
      price = COALESCE((p_product->>'price')::numeric, price),
      size = COALESCE(p_product->>'size', size),
      updated_at = now()
    WHERE id = v_product_id AND shop_id = v_shop_id;

  ELSIF p_op = 'ARCHIVE' THEN
    IF NOT v_caller_is_admin AND NOT v_caller_is_owner THEN
      RAISE EXCEPTION 'Only owners can archive products' USING ERRCODE = '42501';
    END IF;

    UPDATE public.products
    SET
      is_archived = true,
      archived_at = now(),
      archive_reason = COALESCE(p_product->>'reason', 'Archived by user'),
      updated_at = now()
    WHERE id = v_product_id AND shop_id = v_shop_id;

  ELSIF p_op = 'RESTORE' THEN
    IF NOT v_caller_is_admin AND NOT v_caller_is_owner THEN
      RAISE EXCEPTION 'Only owners can restore products' USING ERRCODE = '42501';
    END IF;

    UPDATE public.products
    SET
      is_archived = false,
      archived_at = NULL,
      archive_reason = NULL,
      updated_at = now()
    WHERE id = v_product_id AND shop_id = v_shop_id;

  ELSIF p_op = 'DELETE' THEN
    IF NOT v_caller_is_admin AND NOT v_caller_is_owner THEN
      RAISE EXCEPTION 'Only owners can delete products' USING ERRCODE = '42501';
    END IF;

    SELECT name, sku INTO v_prod_name, v_prod_sku
    FROM public.products
    WHERE id = v_product_id AND shop_id = v_shop_id;

    -- Clean up any Low Stock / Stock Out notifications for this product
    IF v_prod_name IS NOT NULL THEN
      DELETE FROM public.shop_notifications
      WHERE shop_id = v_shop_id
        AND title IN ('Low Stock Alert', 'Stock Out Alert')
        AND (
          message ILIKE '%"' || v_prod_name || '%'
          OR (v_prod_sku IS NOT NULL AND v_prod_sku <> '' AND message ILIKE '%(SKU: ' || v_prod_sku || ')%')
        );
    END IF;

    PERFORM set_config('app.allow_movement_mutation', 'on', true);

    DELETE FROM public.inventory_levels WHERE product_id = v_product_id AND shop_id = v_shop_id;
    DELETE FROM public.inventory_movements WHERE product_id = v_product_id AND shop_id = v_shop_id;
    DELETE FROM public.stock_movements WHERE product_id = v_product_id AND shop_id = v_shop_id;
    DELETE FROM public.products WHERE id = v_product_id AND shop_id = v_shop_id;

    PERFORM set_config('app.allow_movement_mutation', 'off', true);
  END IF;

  RETURN v_product_id;
END;
$$;

COMMIT;
