-- ==============================================================================
-- 20261107140000_customer_returns_and_delete_customer.sql
--
-- Features:
-- 1. Create public.customer_returns table with RLS and indexes.
-- 2. Alter public.sales foreign key to ON DELETE SET NULL so customer deletion
--    preserves historical sale records and financial ledger integrity.
-- 3. Upgrade public.manage_customer to handle p_op = 'DELETE' safely.
-- 4. Create public.process_customer_return RPC to atomically restore inventory,
--    adjust inventory_levels, record paired stock_movements & inventory_movements,
--    and settle customer store credit or refund.
--
-- Safety properties (pre-staging review):
--   * Returns never block owner hard-delete of a product: product_id is
--     nullable with ON DELETE SET NULL (same model as sale_items / po_items in
--     20261028181500). Existing return rows are kept; only the FK action changes.
--   * customer_returns is read-only for clients. All writes go through the
--     SECURITY DEFINER RPC (same model as 019_revoke_direct_writes).
--   * process_customer_return validates that the product, variant, location,
--     customer, sale and sale item all belong to the caller's shop.
--   * Stock is restored exactly once: the totals->levels triggers are suspended
--     while the RPC adjusts the exact room, and the customer_returns row is
--     claimed (INSERT ... ON CONFLICT DO NOTHING) BEFORE any stock changes, so a
--     retried or concurrent duplicate returns the original id and changes nothing.
--   * Both SECURITY DEFINER functions pin search_path = public, pg_temp
--     (pg_temp last). Every relation is schema-qualified; public stays on the
--     path because existing audit / stock-alert triggers fired by these writes
--     inherit the caller's search_path.
--
-- Re-runnable: every DDL statement is idempotent, and if an earlier draft of
-- this migration already created customer_returns, the ALTERs below converge it
-- to the safe definition without touching existing rows.
-- ==============================================================================

BEGIN;

-- ─── 1. customer_returns table ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.customer_returns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id         uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  customer_id     uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  sale_id         uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  sale_item_id    uuid REFERENCES public.sale_items(id) ON DELETE SET NULL,
  product_id      uuid REFERENCES public.products(id) ON DELETE SET NULL,
  variant_id      uuid REFERENCES public.product_variants(id) ON DELETE SET NULL,
  room_id         uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  quantity        integer NOT NULL CHECK (quantity > 0),
  unit_price      numeric(12, 2) NOT NULL DEFAULT 0,
  refund_amount   numeric(12, 2) NOT NULL DEFAULT 0,
  refund_method   text NOT NULL DEFAULT 'credit' CHECK (refund_method IN ('credit', 'cash', 'mpesa', 'other')),
  reason          text,
  user_id         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text
);

-- Converge a pre-existing table (earlier draft used NOT NULL + ON DELETE RESTRICT,
-- which blocked hard_delete_product for any product that had ever been returned).
ALTER TABLE public.customer_returns
  ALTER COLUMN product_id DROP NOT NULL;

ALTER TABLE public.customer_returns
  DROP CONSTRAINT IF EXISTS customer_returns_product_id_fkey;

ALTER TABLE public.customer_returns
  ADD CONSTRAINT customer_returns_product_id_fkey
  FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_customer_returns_shop_created
  ON public.customer_returns (shop_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_returns_customer
  ON public.customer_returns (shop_id, customer_id)
  WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customer_returns_sale
  ON public.customer_returns (shop_id, sale_id)
  WHERE sale_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_returns_idempotency
  ON public.customer_returns (shop_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.customer_returns ENABLE ROW LEVEL SECURITY;

-- Reads: any member of the shop (unchanged).
DROP POLICY IF EXISTS "customer_returns_select" ON public.customer_returns;
CREATE POLICY "customer_returns_select" ON public.customer_returns
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.shop_members
      WHERE shop_id = public.customer_returns.shop_id
        AND user_id = auth.uid()
    )
  );

-- Writes: none for clients. The earlier FOR ALL policy let any member insert,
-- edit or delete return records directly, bypassing stock/credit bookkeeping.
DROP POLICY IF EXISTS "customer_returns_all" ON public.customer_returns;

REVOKE ALL ON TABLE public.customer_returns FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.customer_returns TO authenticated;

-- ─── 2. Fix sales.customer_id Foreign Key ─────────────────────────────────────
-- Ensure sales record stays intact with customer_id = NULL when customer is deleted
ALTER TABLE public.sales
  DROP CONSTRAINT IF EXISTS sales_customer_id_fkey;

ALTER TABLE public.sales
  ADD CONSTRAINT sales_customer_id_fkey
  FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;


-- ─── 3. Upgrade manage_customer RPC (support DELETE) ──────────────────────────
-- Prior definition: 019_revoke_direct_writes.sql
CREATE OR REPLACE FUNCTION public.manage_customer(
  p_op text,
  p_customer jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_customer_id uuid;
  v_shop_id     uuid;
  v_name        text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_customer_id := (p_customer->>'id')::uuid;
  v_shop_id     := (p_customer->>'shop_id')::uuid;

  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  IF p_op = 'INSERT' THEN
    -- ON CONFLICT (id) DO NOTHING below keeps a replay idempotent, but an id
    -- that already belongs to ANOTHER shop must never report success for a
    -- customer that was not saved.
    IF EXISTS (
      SELECT 1 FROM public.customers
      WHERE id = v_customer_id AND shop_id IS DISTINCT FROM v_shop_id
    ) THEN
      RAISE EXCEPTION 'Sync conflict: this customer id is already used by another shop. The customer was not saved.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;

    INSERT INTO public.customers (id, shop_id, name, phone, email, address)
    VALUES (
      v_customer_id, v_shop_id,
      p_customer->>'name', p_customer->>'phone',
      p_customer->>'email', p_customer->>'address'
    )
    ON CONFLICT (id) DO NOTHING;

  ELSIF p_op = 'UPDATE' THEN
    UPDATE public.customers
    SET
      name = COALESCE(p_customer->>'name', name),
      phone = COALESCE(p_customer->>'phone', phone),
      email = COALESCE(p_customer->>'email', email),
      address = COALESCE(p_customer->>'address', address),
      updated_at = now()
    WHERE id = v_customer_id AND shop_id = v_shop_id;

  ELSIF p_op = 'DELETE' THEN
    -- Every statement is scoped by shop_id, so a customer id from another shop
    -- is a silent no-op (idempotent for queued offline replays).
    SELECT name INTO v_name
    FROM public.customers
    WHERE id = v_customer_id AND shop_id = v_shop_id;

    IF FOUND THEN
      -- Detach sales so accounting history is preserved
      UPDATE public.sales
      SET customer_id = NULL
      WHERE customer_id = v_customer_id AND shop_id = v_shop_id;

      -- Detach returns
      UPDATE public.customer_returns
      SET customer_id = NULL
      WHERE customer_id = v_customer_id AND shop_id = v_shop_id;

      -- Delete customer payments
      -- NOTE: business-policy question pending review (payment-history retention).
      DELETE FROM public.customer_payments
      WHERE customer_id = v_customer_id AND shop_id = v_shop_id;

      -- Delete customer record
      DELETE FROM public.customers
      WHERE id = v_customer_id AND shop_id = v_shop_id;

      -- Audit log entry
      -- NOTE: on_customer_modified also logs deletes; de-duplication pending review.
      INSERT INTO public.audit_logs (
        shop_id, user_id, event_type, entity_type, entity_id, payload, severity
      ) VALUES (
        v_shop_id, auth.uid(), 'CUSTOMER_DELETED', 'customers', v_customer_id,
        jsonb_build_object('name', v_name, 'deleted_at', now()),
        'warning'
      );
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported operation %', p_op USING ERRCODE = '22023';
  END IF;

  RETURN v_customer_id;
END;
$$;


-- ─── 4. RPC: process_customer_return ──────────────────────────────────────────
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
  v_prod_room_id    uuid;
  v_target_room_id  uuid;
  v_current_qty     integer;
  v_new_qty         integer;
  v_si_sale_id      uuid;
  v_si_product_id   uuid;
  v_si_variant_id   uuid;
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

  IF v_quantity IS NULL OR v_quantity <= 0 THEN
    RAISE EXCEPTION 'Return quantity must be greater than zero' USING ERRCODE = '22023';
  END IF;

  -- Shop authorization
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- Idempotency fast path (no locks taken). The authoritative exactly-once gate
  -- is the ON CONFLICT claim below; these just avoid needless locking on replay.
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

  -- Product must belong to this shop (row lock serializes concurrent returns
  -- and sales of the same product; same lock order as record_sale / void_sale).
  SELECT room_id, quantity INTO v_prod_room_id, v_current_qty
    FROM public.products
   WHERE id = v_product_id AND shop_id = v_shop_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product % not found in this shop', v_product_id USING ERRCODE = 'P0002';
  END IF;

  -- Variant must belong to that product; variant-tracked products need one.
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

  -- Sale must belong to this shop.
  IF v_sale_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.sales WHERE id = v_sale_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Sale does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Sale item must belong to a sale in this shop, to the given sale, and to the
  -- returned product / variant.
  IF v_sale_item_id IS NOT NULL THEN
    SELECT si.sale_id, si.product_id, si.variant_id
      INTO v_si_sale_id, v_si_product_id, v_si_variant_id
      FROM public.sale_items si
      JOIN public.sales s ON s.id = si.sale_id
     WHERE si.id = v_sale_item_id
       AND s.shop_id = v_shop_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Sale item does not belong to this shop' USING ERRCODE = '42501';
    END IF;

    IF v_sale_id IS NOT NULL AND v_si_sale_id <> v_sale_id THEN
      RAISE EXCEPTION 'Sale item does not belong to the selected sale' USING ERRCODE = '22023';
    END IF;

    IF v_si_product_id IS DISTINCT FROM v_product_id
       OR v_si_variant_id IS DISTINCT FROM v_variant_id THEN
      RAISE EXCEPTION 'Returned product does not match the sale item' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Destination location for returned item: explicit room_id or product's room_id
  v_target_room_id := COALESCE(v_room_id, v_prod_room_id);
  v_new_qty := v_current_qty + v_quantity;

  -- Exactly-once gate: claim the return id BEFORE touching stock. A concurrent
  -- duplicate blocks on the unique index until this transaction ends, then
  -- does nothing; covers both the primary key and the idempotency-key index.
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

  -- The totals->levels triggers (trg_products_to_levels / trg_variants_to_levels)
  -- would ALSO add v_quantity to the primary room on the UPDATE below, double-
  -- counting the return in inventory_levels. Suspend them while this function
  -- adjusts the exact room itself (same pattern as record_sale / void_sale).
  -- With no target room, leave them on so the total is still reflected once.
  IF v_target_room_id IS NOT NULL THEN
    PERFORM set_config('app.skip_level_sync', 'on', true);
  ELSE
    PERFORM set_config('app.skip_level_sync', 'off', true);
  END IF;

  -- 1. Restore Variant or Product stock
  IF v_variant_id IS NOT NULL THEN
    UPDATE public.product_variants
       SET quantity = v_new_qty
     WHERE id = v_variant_id;
  ELSE
    UPDATE public.products
       SET quantity = v_new_qty, updated_at = v_now
     WHERE id = v_product_id;
  END IF;

  -- 2. Adjust location inventory levels
  IF v_target_room_id IS NOT NULL THEN
    PERFORM public.adjust_inventory_level(v_shop_id, v_target_room_id, v_product_id, v_variant_id, v_quantity);
  END IF;
  PERFORM set_config('app.skip_level_sync', 'off', true);

  -- 3. Legacy stock_movements
  INSERT INTO public.stock_movements (
    shop_id, product_id, variant_id, type, delta, snapshot_qty,
    device_id, reason, user_id, synced, created_at
  ) VALUES (
    v_shop_id, v_product_id, v_variant_id, 'IN', v_quantity,
    v_new_qty,
    v_device_id, 'adjustment', v_user_id, true, v_now
  );

  -- 4. Immutable inventory_movements ledger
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

  -- 5. Customer balance adjustment (Store Credit)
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

REVOKE ALL ON FUNCTION public.manage_customer(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manage_customer(text, jsonb) TO authenticated, service_role;

COMMIT;
