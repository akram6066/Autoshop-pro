-- ─────────────────────────────────────────────────────────────────────────────
-- 20261130140000_harden_record_inventory_movement.sql
--
-- Hardens public.record_inventory_movement(jsonb), the client-callable stock
-- adjustment RPC (stock adjustments, damage, loss, found stock, receiving).
-- Prior definition: 20261113180000_reserve_system_ledger_idempotency_keys.sql.
--
-- WHAT WAS WRONG (each one reproduced on PostgreSQL 17.6 before this change):
--
--  1. Client-created system movement types. SALE, SALE_VOID, TRANSFER_OUT and
--     INITIAL_STOCK were accepted from any shop member with no sale, transfer
--     or product behind them (SALE_VOID even REDUCED stock). Nothing in the
--     application sends them, and no database function routes through this RPC
--     with them (INITIAL_STOCK is written by a trigger straight into the
--     ledger). They are now refused.
--  2. Stale stock check. A decrease checked the room's stock BEFORE taking any
--     lock, so a transfer or sale committing in between made the later UPDATE
--     fail on the inventory_levels CHECK with a raw 23514 (27 of 30 racing
--     rounds against a transfer). Stock is now re-read under the row locks and
--     refused with the existing "Insufficient stock ..." messages.
--  3. Inconsistent lock order. The size-variant path locked the variant and
--     never the product, while transfer_stock and record_sale lock product ->
--     variant -> level. Under a three-way race this produced real deadlocks
--     (21 x 40P01 in 30 rounds). Every path now locks product -> variant ->
--     level, the same order as the other stock writers.
--  4. Idempotency was check-then-act with no re-check under the lock. Two
--     concurrent retries of one movement (same id, or same key) both passed the
--     pre-check and all but one died on a raw 23505 unique violation: 158 of
--     180 retries. The data stayed correct (the failed transaction rolled
--     back), but the client was told a movement that HAD been applied had
--     failed, and its retry classifier does not recognise a raw unique
--     violation as permanent. The replay lookup is now repeated under the
--     product lock, and the final insert refuses with the standard
--     "Sync conflict" if a different row owns the id or key.
--  5. Unvalidated input stored in the immutable ledger: reference_id (any
--     shop's row), arbitrary unbounded metadata, unbounded reason / device_id,
--     and a client-chosen created_at of any date.
--
-- WHAT IS PRESERVED
--   * Signature, SECURITY DEFINER, search_path = public, pg_temp, owner, grants.
--   * Every existing error message and SQLSTATE, verbatim (the offline client
--     classifies errors by message: "Insufficient stock", "Invalid", "not
--     found", "does not belong", "Sync conflict" are all permanent failures).
--   * The payload shape of the current AND the deployed (9801c5e) client: the
--     eight types the UI sends, reference_type 'manual_entry' with no
--     reference_id, metadata.reference_note, a client created_at.
--   * The creator-scoped idempotency rules (same shop AND same creator replays,
--     anyone else conflicts) and the reserved system key shapes.
--   * The legacy stock_movements row and the products / variants / levels
--     bookkeeping, byte for byte.
--   * record_stock_movement (the legacy wrapper) is NOT touched: it forwards
--     ADJUSTMENT_IN/OUT, RESTOCK, DAMAGE and LOSS, all still allowed.
--
-- RECORDABLE TYPES (what a client may create)
--   in : RECEIVE, RESTOCK, ADJUSTMENT_IN, RETURN, FOUND
--   out: ADJUSTMENT_OUT, DAMAGE, LOSS
--   RETURN stays because the stock-adjustment modal offers "Customer Return".
--   It adds stock without a sale or a refund; routing it through
--   process_customer_return is a separate product decision (see the report).
--
-- created_at
--   Never rejected (offline sync must keep working), but never trusted: a value
--   inside [now() - 14 days, now() + 5 minutes] is kept (a future value up to
--   the skew is pulled back to now()); anything else becomes now() and the
--   original is recorded by the SERVER in metadata.client_created_at with
--   metadata.created_at_adjusted. Clients cannot set those keys: client
--   metadata is reduced to the one key the UI sends (reference_note).
--
-- Atomic (one transaction); a failure leaves the previous function in place.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 0. Preconditions: fail closed, change nothing ────────────────────────────
DO $$
DECLARE
  v_rel text;
BEGIN
  IF to_regprocedure('public.record_inventory_movement(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.record_inventory_movement(jsonb) does not exist (nothing changed)';
  END IF;
  IF to_regprocedure('public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer) does not exist (nothing changed)';
  END IF;
  FOREACH v_rel IN ARRAY ARRAY[
    'public.products', 'public.product_variants', 'public.rooms', 'public.shop_members',
    'public.inventory_levels', 'public.inventory_movements', 'public.stock_movements'
  ] LOOP
    IF to_regclass(v_rel) IS NULL THEN
      RAISE EXCEPTION 'Precondition failed: % does not exist (nothing changed)', v_rel;
    END IF;
  END LOOP;
  IF to_regtype('public.movement_type') IS NULL OR to_regtype('public.movement_reason') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.movement_type / public.movement_reason do not exist (nothing changed)';
  END IF;
END $$;

-- ─── 1. record_inventory_movement ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_inventory_movement(
  p_movement jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_window          CONSTANT interval := interval '14 days';
  c_skew            CONSTANT interval := interval '5 minutes';
  v_user            uuid := auth.uid();
  v_now             timestamptz := now();

  v_movement_id     uuid;
  v_shop_id         uuid;
  v_product_id      uuid;
  v_variant_id      uuid;
  v_explicit_loc    uuid;
  v_location_id     uuid;
  v_movement_type   text;
  v_raw_qty         bigint;
  v_abs_qty         integer;
  v_quantity        integer;
  v_reason          text;
  v_ref_id          uuid;
  v_ref_type        text;
  v_idempotency_key text;
  v_metadata        jsonb := '{}'::jsonb;
  v_client_created  timestamptz;
  v_created_at      timestamptz;

  v_prod_qty        integer;
  v_prod_room       uuid;
  v_current_qty     integer;
  v_new_qty         integer;
  v_level_qty       integer;

  v_existing_id     uuid;
  v_existing_shop   uuid;
  v_existing_user   uuid;
  v_found_by_id     boolean;
  v_rows            integer;
  v_ref_ok          boolean;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_movement IS NULL OR jsonb_typeof(p_movement) <> 'object' THEN
    RAISE EXCEPTION 'Invalid movement: expected a JSON object';
  END IF;

  v_movement_id     := COALESCE(NULLIF(p_movement->>'id', '')::uuid, gen_random_uuid());
  v_shop_id         := (p_movement->>'shop_id')::uuid;
  v_product_id      := (p_movement->>'product_id')::uuid;
  v_variant_id      := NULLIF(p_movement->>'variant_id', '')::uuid;
  v_explicit_loc    := NULLIF(p_movement->>'location_id', '')::uuid;
  v_movement_type   := UPPER(p_movement->>'movement_type');
  v_raw_qty         := (p_movement->>'quantity')::bigint;
  v_reason          := p_movement->>'reason';
  v_ref_id          := NULLIF(p_movement->>'reference_id', '')::uuid;
  v_ref_type        := NULLIF(btrim(p_movement->>'reference_type'), '');
  v_idempotency_key := NULLIF(p_movement->>'idempotency_key', '');
  v_client_created  := (p_movement->>'created_at')::timestamptz;

  IF v_raw_qty IS NULL OR ABS(v_raw_qty) < 1 THEN
    RAISE EXCEPTION 'Movement quantity must be greater than zero';
  END IF;
  IF ABS(v_raw_qty) > 2147483647 THEN
    RAISE EXCEPTION 'Invalid movement: quantity is too large';
  END IF;
  v_abs_qty := ABS(v_raw_qty)::integer;

  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = v_user
  ) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  -- Reserved key shapes: record_sale, void_sale, process_customer_return and
  -- transfer_stock write their ledger rows with SYSTEM-DERIVED keys, always
  -- ON CONFLICT (shop_id, idempotency_key) DO NOTHING. A client that could
  -- claim such a key first would make the real operation apply its stock
  -- change while its ledger row is silently skipped. Client keys therefore may
  -- not take any of these shapes (the app's own keys are adj_<uuid> or a
  -- command uuid):
  --   <anything>:item:<uuid>   <anything>:ord:<digits>      (record_sale)
  --   void:...                 return:...                   (void / return)
  --   transfer_out:...         transfer_in:...              (transfer_stock)
  IF v_idempotency_key IS NOT NULL AND (
       v_idempotency_key ~* '^(void|return|transfer_out|transfer_in):'
    OR v_idempotency_key ~* ':item:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR v_idempotency_key ~* ':ord:[0-9]+$'
  ) THEN
    RAISE EXCEPTION 'Invalid idempotency_key: this form is reserved for system-generated ledger entries.' USING ERRCODE = '22023';
  END IF;
  IF v_idempotency_key IS NOT NULL AND char_length(v_idempotency_key) > 200 THEN
    RAISE EXCEPTION 'Invalid idempotency_key: too long (max 200 characters).' USING ERRCODE = '22023';
  END IF;

  -- ── Replay fast path (BEFORE the content rules, on purpose) ────────────────
  -- A movement applied before these rules existed must still replay as an
  -- idempotent success. Only the SAME shop AND the SAME creator is a replay;
  -- any other owner of the id or key is a conflict, never a success for a
  -- movement that was not made. One statement covers id and key.
  SELECT m.id, m.shop_id, m.performed_by, (m.id = v_movement_id)
    INTO v_existing_id, v_existing_shop, v_existing_user, v_found_by_id
    FROM public.inventory_movements m
   WHERE m.id = v_movement_id
      OR (v_idempotency_key IS NOT NULL AND m.shop_id = v_shop_id AND m.idempotency_key = v_idempotency_key)
   ORDER BY (m.id = v_movement_id) DESC
   LIMIT 1;
  IF FOUND THEN
    IF v_found_by_id THEN
      IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN
        RETURN v_existing_id;
      END IF;
      RAISE EXCEPTION 'Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_user = v_user THEN
      RETURN v_existing_id;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- ── Content rules ───────────────────────────────────────────────────────────
  -- Type: only what the UI and the offline queue actually send. The
  -- system-owned types are written by record_sale, void_sale, transfer_stock
  -- and the product trigger, never by a client.
  IF v_movement_type IN ('RECEIVE', 'RESTOCK', 'ADJUSTMENT_IN', 'RETURN', 'FOUND') THEN
    v_quantity := v_abs_qty;
  ELSIF v_movement_type IN ('ADJUSTMENT_OUT', 'DAMAGE', 'LOSS') THEN
    v_quantity := -v_abs_qty;
  ELSIF v_movement_type IN ('SALE', 'SALE_VOID', 'TRANSFER_OUT', 'TRANSFER_IN', 'INITIAL_STOCK') THEN
    RAISE EXCEPTION 'Invalid movement_type: % is recorded by the system and cannot be created here', v_movement_type;
  ELSE
    RAISE EXCEPTION 'Invalid movement_type: %', v_movement_type;
  END IF;

  IF v_reason IS NOT NULL AND char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Reason is too long (max 500 characters)';
  END IF;
  IF v_ref_type IS NOT NULL AND char_length(v_ref_type) > 50 THEN
    RAISE EXCEPTION 'Invalid reference_type: too long (max 50 characters)';
  END IF;

  -- Metadata: reduced to the one key the UI sends. Anything else (including the
  -- server-set keys below, and system keys such as transfer_id / dest_shop_name
  -- / sale_id) is dropped, not rejected, so an old queued entry still syncs.
  IF jsonb_typeof(p_movement->'metadata') = 'object' THEN
    SELECT COALESCE(jsonb_object_agg(e.key, to_jsonb(left(e.value #>> '{}', 500))), '{}'::jsonb)
      INTO v_metadata
      FROM jsonb_each(p_movement->'metadata') AS e
     WHERE e.key = 'reference_note' AND jsonb_typeof(e.value) = 'string';
  END IF;

  -- created_at: kept when plausible, otherwise replaced by the server clock with
  -- the original preserved by the server (never client-controlled).
  IF v_client_created IS NULL THEN
    v_created_at := v_now;
  ELSIF v_client_created > v_now + c_skew THEN
    v_created_at := v_now;
    v_metadata := v_metadata || jsonb_build_object('client_created_at', v_client_created, 'created_at_adjusted', 'future');
  ELSIF v_client_created < v_now - c_window THEN
    v_created_at := v_now;
    v_metadata := v_metadata || jsonb_build_object('client_created_at', v_client_created, 'created_at_adjusted', 'older_than_14_days');
  ELSE
    v_created_at := LEAST(v_client_created, v_now);
  END IF;

  -- Reference: a non-null id must point at a row of a KNOWN type that belongs to
  -- THIS shop. A missing row and another shop's row give the same error.
  IF v_ref_id IS NOT NULL THEN
    IF v_ref_type IS NULL THEN
      RAISE EXCEPTION 'Invalid reference: a reference id needs a reference_type';
    END IF;
    CASE lower(v_ref_type)
      WHEN 'sale' THEN
        SELECT EXISTS (SELECT 1 FROM public.sales WHERE id = v_ref_id AND shop_id = v_shop_id) INTO v_ref_ok;
      WHEN 'purchase_order' THEN
        SELECT EXISTS (SELECT 1 FROM public.purchase_orders WHERE id = v_ref_id AND shop_id = v_shop_id) INTO v_ref_ok;
      WHEN 'transfer' THEN
        SELECT EXISTS (SELECT 1 FROM public.stock_transfers WHERE id = v_ref_id AND (from_shop_id = v_shop_id OR to_shop_id = v_shop_id)) INTO v_ref_ok;
      WHEN 'customer_return' THEN
        SELECT EXISTS (SELECT 1 FROM public.customer_returns WHERE id = v_ref_id AND shop_id = v_shop_id) INTO v_ref_ok;
      ELSE
        RAISE EXCEPTION 'Invalid reference_type: %', v_ref_type;
    END CASE;
    IF NOT v_ref_ok THEN
      RAISE EXCEPTION 'Reference not found';
    END IF;
  END IF;

  -- ── Locks: product -> variant -> level, the order every stock writer uses ───
  -- The product is looked up and locked in ONE statement, scoped to the shop
  -- the caller belongs to: a missing product and another shop's product give
  -- the same error.
  SELECT p.quantity, p.room_id
    INTO v_prod_qty, v_prod_room
    FROM public.products p
   WHERE p.id = v_product_id AND p.shop_id = v_shop_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;

  -- Replay re-check UNDER the lock: a concurrent identical retry that waited
  -- for this lock now finds the committed row and returns idempotently instead
  -- of dying on the unique index. (Same rules as the fast path above.)
  SELECT m.id, m.shop_id, m.performed_by, (m.id = v_movement_id)
    INTO v_existing_id, v_existing_shop, v_existing_user, v_found_by_id
    FROM public.inventory_movements m
   WHERE m.id = v_movement_id
      OR (v_idempotency_key IS NOT NULL AND m.shop_id = v_shop_id AND m.idempotency_key = v_idempotency_key)
   ORDER BY (m.id = v_movement_id) DESC
   LIMIT 1;
  IF FOUND THEN
    IF v_found_by_id THEN
      IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN
        RETURN v_existing_id;
      END IF;
      RAISE EXCEPTION 'Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_user = v_user THEN
      RETURN v_existing_id;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  IF v_explicit_loc IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rooms WHERE id = v_explicit_loc AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  IF v_variant_id IS NOT NULL THEN
    SELECT v.quantity
      INTO v_current_qty
      FROM public.product_variants v
     WHERE v.id = v_variant_id AND v.product_id = v_product_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant not found';
    END IF;
  ELSE
    v_current_qty := v_prod_qty;
  END IF;

  v_location_id := COALESCE(v_explicit_loc, v_prod_room);

  -- ── Stock validation on the CURRENT, LOCKED values ──────────────────────────
  IF v_quantity < 0 THEN
    -- A location the caller chose is checked first (existing message order).
    IF v_explicit_loc IS NOT NULL THEN
      SELECT l.quantity INTO v_level_qty
        FROM public.inventory_levels l
       WHERE l.shop_id = v_shop_id AND l.room_id = v_location_id
         AND l.product_id = v_product_id AND l.variant_id IS NOT DISTINCT FROM v_variant_id
         FOR UPDATE;
      IF v_level_qty IS NULL OR v_level_qty < v_abs_qty THEN
        RAISE EXCEPTION 'Insufficient stock in chosen location (available: %, requested: %)', COALESCE(v_level_qty, 0), v_abs_qty;
      END IF;
    END IF;

    IF v_current_qty < v_abs_qty THEN
      RAISE EXCEPTION 'Insufficient stock (available: %, requested: %)', v_current_qty, v_abs_qty;
    END IF;

    -- A DEFAULTED location (the product's own room) is validated too, under the
    -- lock; before, only the CHECK constraint stood between it and negative
    -- stock, surfacing as a raw 23514.
    IF v_explicit_loc IS NULL AND v_location_id IS NOT NULL THEN
      SELECT l.quantity INTO v_level_qty
        FROM public.inventory_levels l
       WHERE l.shop_id = v_shop_id AND l.room_id = v_location_id
         AND l.product_id = v_product_id AND l.variant_id IS NOT DISTINCT FROM v_variant_id
         FOR UPDATE;
      IF v_level_qty IS NULL OR v_level_qty < v_abs_qty THEN
        RAISE EXCEPTION 'Insufficient stock in chosen location (available: %, requested: %)', COALESCE(v_level_qty, 0), v_abs_qty;
      END IF;
    END IF;
  ELSIF v_current_qty::bigint + v_quantity > 2147483647 THEN
    RAISE EXCEPTION 'Invalid movement: the resulting stock would be too large';
  END IF;

  v_new_qty := v_current_qty + v_quantity;

  -- ── Writes ──────────────────────────────────────────────────────────────────
  -- Trigger-based level sync is suspended; the location level is adjusted
  -- explicitly, once, below.
  PERFORM set_config('app.skip_level_sync', 'on', true);

  IF v_variant_id IS NOT NULL THEN
    UPDATE public.product_variants SET quantity = v_new_qty WHERE id = v_variant_id;
  ELSE
    UPDATE public.products SET quantity = v_new_qty, updated_at = now() WHERE id = v_product_id;
  END IF;

  IF v_location_id IS NOT NULL THEN
    PERFORM public.adjust_inventory_level(v_shop_id, v_location_id, v_product_id, v_variant_id, v_quantity);
  END IF;
  PERFORM set_config('app.skip_level_sync', 'off', true);

  -- Immutable ledger record. ON CONFLICT turns a unique violation by ANOTHER
  -- row (for example the same key used on a different product, which the
  -- product lock cannot serialize) into the standard sync conflict; the raise
  -- rolls back the stock change above.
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
  ) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'Sync conflict: this stock movement id or key is already used by another movement. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Backwards-compatible legacy stock_movements entry
  INSERT INTO public.stock_movements (
    id, shop_id, product_id, variant_id, type, delta, snapshot_qty,
    device_id, reason, user_id, synced, created_at
  ) VALUES (
    v_movement_id, v_shop_id, v_product_id, v_variant_id,
    CASE WHEN v_quantity > 0 THEN 'IN'::public.movement_type ELSE 'OUT'::public.movement_type END,
    v_abs_qty, v_new_qty,
    left(COALESCE(p_movement->>'device_id', 'server'), 100),
    CASE
      WHEN v_movement_type IN ('RESTOCK', 'RECEIVE') THEN 'restock'::public.movement_reason
      ELSE 'adjustment'::public.movement_reason
    END,
    v_user, true, v_created_at
  ) ON CONFLICT (id) DO NOTHING;

  RETURN v_movement_id;
END;
$$;

-- Grants exactly as before: signed-in users and the service role only.
REVOKE ALL ON FUNCTION public.record_inventory_movement(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_inventory_movement(jsonb) TO authenticated, service_role;

COMMIT;
