-- ==============================================================================
-- TEST FIXTURE — NOT A MIGRATION. NEVER APPLY TO ANY DATABASE.
--
-- Verbatim copy of the ORIGINAL (defective) draft of
-- supabase/migrations/20261107140000_customer_returns_and_delete_customer.sql,
-- captured during the 2026-11-11 pre-staging review. tests/db runs its
-- regression checks against this draft and asserts that they FAIL, proving the
-- checks detect the five defects fixed in the real migration:
--   1. returns double-counted in inventory_levels
--   2. ON DELETE RESTRICT blocked product hard delete
--   3. FOR ALL policy allowed direct client writes
--   4. no tenant validation of room / customer / sale / sale item
--   5. SECURITY DEFINER functions without a pinned search_path
-- ==============================================================================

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
-- ==============================================================================

BEGIN;

-- ─── 1. customer_returns table ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.customer_returns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id         uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  customer_id     uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  sale_id         uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  sale_item_id    uuid REFERENCES public.sale_items(id) ON DELETE SET NULL,
  product_id      uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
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

DROP POLICY IF EXISTS "customer_returns_select" ON public.customer_returns;
CREATE POLICY "customer_returns_select" ON public.customer_returns
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.shop_members
      WHERE shop_id = public.customer_returns.shop_id
        AND user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "customer_returns_all" ON public.customer_returns;
CREATE POLICY "customer_returns_all" ON public.customer_returns
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM public.shop_members
      WHERE shop_id = public.customer_returns.shop_id
        AND user_id = auth.uid()
    )
  );

-- ─── 2. Fix sales.customer_id Foreign Key ─────────────────────────────────────
-- Ensure sales record stays intact with customer_id = NULL when customer is deleted
ALTER TABLE public.sales
  DROP CONSTRAINT IF EXISTS sales_customer_id_fkey;

ALTER TABLE public.sales
  ADD CONSTRAINT sales_customer_id_fkey
  FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;


-- ─── 3. Upgrade manage_customer RPC (support DELETE) ──────────────────────────
CREATE OR REPLACE FUNCTION public.manage_customer(
  p_op text,
  p_customer jsonb
)
RETURNS uuid AS $$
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
      DELETE FROM public.customer_payments
      WHERE customer_id = v_customer_id AND shop_id = v_shop_id;

      -- Delete customer record
      DELETE FROM public.customers
      WHERE id = v_customer_id AND shop_id = v_shop_id;

      -- Audit log entry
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
$$ LANGUAGE plpgsql SECURITY DEFINER;


-- ─── 4. RPC: process_customer_return ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.process_customer_return(
  p_return jsonb
)
RETURNS uuid AS $$
DECLARE
  v_return_id      uuid;
  v_shop_id        uuid;
  v_customer_id    uuid;
  v_sale_id        uuid;
  v_sale_item_id   uuid;
  v_product_id     uuid;
  v_variant_id     uuid;
  v_room_id        uuid;
  v_quantity       integer;
  v_unit_price     numeric;
  v_refund_amount  numeric;
  v_refund_method  text;
  v_reason         text;
  v_idempotency_key text;
  v_prod_room_id   uuid;
  v_target_room_id uuid;
  v_current_qty    integer;
  v_new_qty        integer;
  v_user_id        uuid;
  v_device_id      text;
  v_now            timestamptz;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_user_id         := auth.uid();
  v_return_id       := COALESCE((p_return->>'id')::uuid, gen_random_uuid());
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
  v_idempotency_key := NULLIF(p_return->>'idempotency_key', '');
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

  -- Idempotency check 1: UUID
  IF EXISTS (SELECT 1 FROM public.customer_returns WHERE id = v_return_id) THEN
    RETURN v_return_id;
  END IF;

  -- Idempotency check 2: idempotency_key
  IF v_idempotency_key IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.customer_returns WHERE shop_id = v_shop_id AND idempotency_key = v_idempotency_key) THEN
      RETURN v_return_id;
    END IF;
  END IF;

  -- Validate product exists and belongs to shop
  SELECT room_id, quantity INTO v_prod_room_id, v_current_qty
  FROM public.products
  WHERE id = v_product_id AND shop_id = v_shop_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product % not found in this shop', v_product_id USING ERRCODE = 'P0002';
  END IF;

  -- Destination location for returned item: explicit room_id or product's room_id
  v_target_room_id := COALESCE(v_room_id, v_prod_room_id);

  -- 1. Restore Variant or Product stock
  IF v_variant_id IS NOT NULL THEN
    SELECT quantity INTO v_current_qty
    FROM public.product_variants
    WHERE id = v_variant_id AND product_id = v_product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant % not found for product %', v_variant_id, v_product_id USING ERRCODE = 'P0002';
    END IF;

    v_new_qty := v_current_qty + v_quantity;

    UPDATE public.product_variants
    SET quantity = v_new_qty
    WHERE id = v_variant_id;
  ELSE
    v_new_qty := v_current_qty + v_quantity;

    UPDATE public.products
    SET quantity = v_new_qty, updated_at = v_now
    WHERE id = v_product_id;
  END IF;

  -- 2. Adjust location inventory levels
  IF v_target_room_id IS NOT NULL THEN
    PERFORM public.adjust_inventory_level(v_shop_id, v_target_room_id, v_product_id, v_variant_id, v_quantity);
  END IF;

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

  -- 6. Insert into customer_returns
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
  );

  RETURN v_return_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION public.process_customer_return(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.manage_customer(text, jsonb) TO authenticated;

COMMIT;
