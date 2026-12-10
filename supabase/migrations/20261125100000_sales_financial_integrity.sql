-- 20261125100000_sales_financial_integrity.sql
--
-- Sales financial integrity (audit "Sales and POS integrity", findings 1-3).
--
-- CUSTOMER CREDIT: nothing new. customers.balance is the single ledger:
-- negative = the customer owes, positive = credit. record_customer_payment
-- already adds the amount to the balance, so a payment clears debt first and
-- any excess stays as positive balance (credit); it is one transaction and
-- idempotent on the payment id (same shop + same user), so an offline retry
-- cannot add the credit twice. Credit is consumed by later credit / partly paid
-- sales, which subtract their unpaid part from the same balance. This
-- migration does not touch that path.
--
-- record_sale (body = 20261117120000 plus the marked block and one line):
--   * the sale needs at least one item;
--   * total_amount >= 0; amount_paid >= 0 and not above the total (extra money
--     is a customer payment, the audited way to create credit);
--   * an unpaid part (credit / partial) needs a customer, so debt can no longer
--     be lost silently;
--   * every item needs a quantity and a price >= 0. Prices are NOT restricted:
--     staff may sell above or below the catalog price;
--   * total = sum(quantity * unit_price) + delivery fee. The fee is not stored
--     anywhere (it was only folded into total_amount), so: a payload with
--     delivery_fee is checked exactly; an older payload without it may exceed
--     the items only when it carries a delivery_address, otherwise it must
--     equal the items;
--   * status is always 'completed' (a client could send 'voided', hiding the
--     sale from reports while stock was deducted and void_sale refused it).
--   Validation runs AFTER the idempotency checks, so a replay of a sale that was
--   accepted earlier is still answered with its id.
--
-- record_customer_payment (body = 20261113170000 plus the marked block): the
--   amount must be greater than 0 (explicit message; the table CHECK stays as
--   backstop). Unchanged: balance = balance + amount, so debt is cleared first
--   and the excess is credit; atomic; idempotent on the payment id.
--
-- process_customer_return (body = 20261113170000 plus the marked block and the
--   sale-line price read): the unit price comes from the original sale item and
--   the refund cannot exceed quantity * that price (a smaller refund is fine).
--   The credited customer is derived from the ORIGINAL SALE: a payload customer
--   that is not the sale's customer is rejected (22023), a walk-in sale has no
--   customer to credit, and a payload without a customer on a customer's sale
--   credits that sale's customer. Stock, counters and the 'credit' refund
--   mechanics are unchanged.
--
-- Signatures, SECURITY DEFINER, search_path and grants are unchanged (CREATE OR
-- REPLACE keeps them). Existing rows are not rewritten. Recovery: forward-fix.

BEGIN;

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

  -- Delivery: clients that send delivery_fee are checked exactly. Older queued
  -- payloads have no fee field (the fee was only folded into total_amount): for
  -- those the total may exceed the items only when the sale is a delivery.
  IF jsonb_typeof(p_sale->'delivery_fee') = 'number' THEN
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
  ELSIF round(v_total_amount, 2) <> round(v_items_total, 2) THEN
    RAISE EXCEPTION 'Invalid sale: the total does not match the items' USING ERRCODE = '22023';
  END IF;
  -- [sales-integrity:end]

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

  -- [sales-integrity:begin] A payment is money received: it must be positive
  -- (a negative one would silently ADD debt). Any amount above the customer's
  -- debt stays on the balance as credit. After the replay check, so an
  -- accepted payment's retry still returns its id.
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid payment: the amount must be greater than 0' USING ERRCODE = '22023';
  END IF;
  -- [sales-integrity:end]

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
  v_sale_customer_id uuid;
  v_si_sale_id      uuid;
  v_si_product_id   uuid;
  v_si_variant_id   uuid;
  v_si_quantity     integer;
  v_si_returned     integer;
  v_si_unit_price   numeric;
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
  SELECT status, customer_id INTO v_sale_status, v_sale_customer_id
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

  -- [sales-integrity:begin] Who is credited is decided by the ORIGINAL sale, not
  -- by the payload: a customer named in the payload must be the sale's customer
  -- (a walk-in sale has none), and the credit below goes to the sale's customer.
  -- Runs after both replay checks, so a return accepted earlier is still
  -- answered with its id.
  -- (a customer of another shop keeps the established refusal and message)
  IF v_customer_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers WHERE id = v_customer_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
  END IF;
  IF v_customer_id IS NOT NULL AND v_customer_id IS DISTINCT FROM v_sale_customer_id THEN
    RAISE EXCEPTION 'Invalid return: the customer does not match the sale' USING ERRCODE = '22023';
  END IF;
  v_customer_id := v_sale_customer_id;
  -- [sales-integrity:end]

  -- Lock 2: the sale line. Must belong to this sale and match the product.
  SELECT sale_id, product_id, variant_id, quantity, returned_quantity, unit_price
    INTO v_si_sale_id, v_si_product_id, v_si_variant_id, v_si_quantity, v_si_returned, v_si_unit_price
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

  -- [sales-integrity:begin] The refund is derived from the ORIGINAL sale line:
  -- the unit price is the price it was sold at (any price the payload sent is
  -- ignored), and a refund can never exceed the value of the quantity returned.
  -- A smaller refund is allowed. Nothing else about returns changes.
  v_unit_price    := COALESCE(v_si_unit_price, 0);
  v_refund_amount := COALESCE(NULLIF(p_return->>'refund_amount', '')::numeric, v_quantity * v_unit_price);
  IF v_refund_amount < 0 OR round(v_refund_amount, 2) > round(v_quantity * v_unit_price, 2) THEN
    RAISE EXCEPTION 'Invalid return: the refund cannot exceed % (% x the price it was sold at)',
      round(v_quantity * v_unit_price, 2), v_quantity
      USING ERRCODE = '22023';
  END IF;
  -- [sales-integrity:end]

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
