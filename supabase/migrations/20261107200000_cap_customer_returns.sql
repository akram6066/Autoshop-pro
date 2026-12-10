-- ==============================================================================
-- 20261107200000_cap_customer_returns.sql
--
-- Server-side cap on customer returns + return/void exclusivity.
--
-- 1. sale_items.returned_quantity: database-enforced counter
--      CHECK (returned_quantity >= 0 AND returned_quantity <= quantity)
--    Back-filled from existing customer_returns rows.
-- 2. process_customer_return:
--      * requires sale_id AND sale_item_id (no free-standing refunds)
--      * rejects returns against voided sales
--      * increments the counter in the same transaction as the return row, so a
--        return that would exceed the sold quantity changes nothing
-- 3. void_sale: refuses to void a sale once any of its items has been returned.
-- 4. Convergence: re-asserts the security/integrity fixes of
--    20261107140000 idempotently. Local CLI activity shows that an earlier draft
--    of 20261107140000 may already be applied on a linked project; the CLI never
--    re-runs an applied version, so those fixes are repeated here.
--
-- Lock order (all paths take the sale row FIRST, then sale item, product,
-- variant, inventory levels):
--   process_customer_return: sales -> sale_items -> products -> product_variants -> inventory_levels
--   void_sale:               sales -> products -> product_variants -> inventory_levels
-- A return and a void of the same sale therefore serialize on the sale row; the
-- second one re-reads committed state after the lock and is rejected.
--
-- Idempotency (offline replay): a request whose id / idempotency_key was already
-- processed returns the ORIGINAL return id — before the cap, the void check or
-- any lock — and again under the sale lock, for a racing duplicate.
--
-- Prior definitions:
--   process_customer_return  20261107140000_customer_returns_and_delete_customer.sql
--   void_sale                20261107190000_room_aware_pos_sales_and_transfer_hardening.sql
-- Recovery: forward-fix only.
-- ==============================================================================

BEGIN;

-- ─── 1. Returned-quantity counter ─────────────────────────────────────────────
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS returned_quantity integer NOT NULL DEFAULT 0;

-- Back-fill from returns recorded before this migration (no-op on a fresh DB).
UPDATE public.sale_items si
   SET returned_quantity = r.qty
  FROM (
    SELECT sale_item_id, sum(quantity)::integer AS qty
      FROM public.customer_returns
     WHERE sale_item_id IS NOT NULL
     GROUP BY sale_item_id
  ) r
 WHERE si.id = r.sale_item_id
   AND si.returned_quantity IS DISTINCT FROM r.qty;

-- Enforced for every new write immediately (NOT VALID). Existing rows are then
-- validated; if historical over-returns exist the constraint stays NOT VALID
-- (still enforced for new writes) and a WARNING lists the count, rather than
-- blocking the deploy or silently rewriting history.
ALTER TABLE public.sale_items
  DROP CONSTRAINT IF EXISTS chk_sale_items_returned_quantity;

ALTER TABLE public.sale_items
  ADD CONSTRAINT chk_sale_items_returned_quantity
  CHECK (returned_quantity >= 0 AND returned_quantity <= quantity) NOT VALID;

DO $$
DECLARE
  v_over integer;
BEGIN
  SELECT count(*) INTO v_over
    FROM public.sale_items
   WHERE returned_quantity < 0 OR returned_quantity > quantity;

  IF v_over = 0 THEN
    ALTER TABLE public.sale_items VALIDATE CONSTRAINT chk_sale_items_returned_quantity;
  ELSE
    RAISE WARNING 'chk_sale_items_returned_quantity left NOT VALID: % sale item(s) were over-returned before this migration; review them manually', v_over;
  END IF;
END $$;

-- ─── 2. Convergence of 20261107140000 fixes (idempotent) ─────────────────────
ALTER TABLE public.customer_returns
  ALTER COLUMN product_id DROP NOT NULL;

ALTER TABLE public.customer_returns
  DROP CONSTRAINT IF EXISTS customer_returns_product_id_fkey;

ALTER TABLE public.customer_returns
  ADD CONSTRAINT customer_returns_product_id_fkey
  FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;

DROP POLICY IF EXISTS "customer_returns_all" ON public.customer_returns;
REVOKE ALL ON TABLE public.customer_returns FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.customer_returns TO authenticated;

ALTER FUNCTION public.manage_customer(text, jsonb) SET search_path = public, pg_temp;
REVOKE ALL ON FUNCTION public.manage_customer(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manage_customer(text, jsonb) TO authenticated, service_role;

-- ─── 3. process_customer_return (capped, sale-bound) ─────────────────────────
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

  -- Idempotency fast path: an already-processed request returns its ORIGINAL
  -- id before any validation, so offline replays succeed even after the line
  -- was used up or the payload is otherwise no longer acceptable.
  SELECT id INTO v_existing_id
    FROM public.customer_returns
   WHERE id = v_return_id AND shop_id = v_shop_id;
  IF FOUND THEN
    RETURN v_existing_id;
  END IF;

  IF v_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing_id
      FROM public.customer_returns
     WHERE shop_id = v_shop_id AND idempotency_key = v_idempotency_key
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
   WHERE (id = v_return_id AND shop_id = v_shop_id)
      OR (v_idempotency_key IS NOT NULL
          AND shop_id = v_shop_id
          AND idempotency_key = v_idempotency_key)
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
    SELECT id INTO v_existing_id
      FROM public.customer_returns
     WHERE id = v_return_id
        OR (v_idempotency_key IS NOT NULL
            AND shop_id = v_shop_id
            AND idempotency_key = v_idempotency_key)
     LIMIT 1;
    RETURN COALESCE(v_existing_id, v_return_id);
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

REVOKE ALL ON FUNCTION public.process_customer_return(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_customer_return(jsonb) TO authenticated, service_role;

-- ─── 4. void_sale (blocked once anything was returned) ───────────────────────
CREATE OR REPLACE FUNCTION public.void_sale(
  p_sale_id uuid,
  p_shop_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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

  -- Lock 1: the sale (same first lock as process_customer_return).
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

  -- Read after the lock, so a return committed just before is always seen.
  IF EXISTS (
       SELECT 1 FROM public.sale_items
        WHERE sale_id = p_sale_id AND returned_quantity > 0
     )
     OR EXISTS (
       SELECT 1 FROM public.customer_returns
        WHERE sale_id = p_sale_id AND shop_id = p_shop_id
     ) THEN
    RAISE EXCEPTION 'Invalid void: items from this sale have been returned. Process the remaining items as returns instead.'
      USING ERRCODE = '22023';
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

COMMIT;
