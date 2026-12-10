-- ─────────────────────────────────────────────────────────────────────────────
-- 20261204110000_reject_negative_movement_quantities.sql
--
-- record_inventory_movement: a movement quantity is a positive whole number.
-- Prior definition: 20261130180000_require_size_for_sized_product_movements.sql, whose
-- rules are ALL carried here unchanged (client-creatable types only, stock re-read under
-- the product -> variant -> level locks, replay re-checked under the lock, size required
-- for sized products, location always resolved, validated references, clamped created_at,
-- reserved idempotency keys, ...). A complete CREATE OR REPLACE.
--
-- PROBLEM (measured on PostgreSQL 17.6, Phase 6): the function took ABS() of the quantity
-- and decided the direction from movement_type alone. A RESTOCK with quantity -50 was
-- therefore ACCEPTED and ADDED 50 (stock 3 -> 53). The app never sends a negative number
-- (isValidMovementQuantity / the zod schema require >= 1), so this is defence in depth, but
-- a buggy or hand-written client got an increase instead of an error, and the offline
-- client's local replay (which treats a non-positive quantity as "nothing") disagreed with
-- the server about what the same entry did.
--
-- RULE. The INPUT quantity is a positive whole number, always a magnitude:
--   RECEIVE / RESTOCK / ADJUSTMENT_IN / RETURN / FOUND            add it
--   ADJUSTMENT_OUT / DAMAGE / LOSS                                 remove it (still sent positive)
--   the ledger stores the SIGNED value (unchanged); nothing about outbound semantics moves.
-- record_sale items, transfer_stock and customer returns already follow this rule.
--
--   * zero / NULL     refused as before, BEFORE the replay path, 'Movement quantity must be
--                     greater than zero' (existing message, existing tests).
--   * not a whole number (2.5, 'abc', out of range)
--                     refused BEFORE the replay path with the new message (was a raw 22P02 /
--                     22003). Safe: whatever the old cast accepted still parses identically.
--   * negative        refused AFTER the replay fast path with the new message, so a movement
--                     applied under the old ABS() behaviour still replays as a success.
-- The new message, 'Invalid movement: quantity must be a whole number greater than 0',
-- depends on the payload alone and is added to the offline client's list of refusals that
-- PROVE a movement was never recorded (src/lib/sync/movementOutcome.ts). Raised with SQLSTATE
-- 22023, which /api/sync already reports as a permanent, deterministic refusal.
--
-- record_stock_movement (the legacy wrapper) forwards delta as the quantity, so it inherits the
-- rule; current producers only send type IN with a positive delta.
--
-- Signature, SECURITY DEFINER, search_path = public, pg_temp, owner, grants and every other
-- message are unchanged. Forward-only; atomic.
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
  -- Only ever replace the body this file was written against.
  IF position('[size-required:begin]' IN pg_get_functiondef('public.record_inventory_movement(jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: record_inventory_movement is not the 20261130180000 definition (nothing changed)';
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
  v_rooms           uuid[];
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
  v_reason          := p_movement->>'reason';
  v_ref_id          := NULLIF(p_movement->>'reference_id', '')::uuid;
  v_ref_type        := NULLIF(btrim(p_movement->>'reference_type'), '');
  v_idempotency_key := NULLIF(p_movement->>'idempotency_key', '');
  v_client_created  := (p_movement->>'created_at')::timestamptz;

  -- [qty-positive:parse:begin] The quantity must be a whole number. Anything the old
  -- ::bigint cast accepted still parses exactly as before (so a movement applied earlier
  -- still replays); what it rejected (2.5, 'abc', out of range) used to surface as a raw
  -- 22P02 / 22003 and now gets the same clean refusal as a negative quantity. Never
  -- recorded, never recordable: it depends on the payload alone.
  BEGIN
    v_raw_qty := (p_movement->>'quantity')::bigint;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'Invalid movement: quantity must be a whole number greater than 0' USING ERRCODE = '22023';
  END;
  -- [qty-positive:parse:end]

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
  -- [qty-positive:negative:begin] A movement quantity is a POSITIVE MAGNITUDE: the
  -- direction comes only from movement_type (ADJUSTMENT_OUT / DAMAGE / LOSS take stock
  -- out, every other client type puts it in). Until now ABS() turned -50 on a RESTOCK
  -- into +50. Refused here, AFTER the replay fast path on purpose: a movement that was
  -- applied under the old ABS() behaviour must keep replaying as a success (refusing
  -- that replay would read as "never recorded" to the offline client, which would then
  -- discard the entry and reverse local stock the server still holds). Zero and NULL
  -- are refused above, before the replay path, with their original message.
  IF v_raw_qty < 0 THEN
    RAISE EXCEPTION 'Invalid movement: quantity must be a whole number greater than 0' USING ERRCODE = '22023';
  END IF;
  -- [qty-positive:negative:end]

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

  -- Metadata: reduced to the keys the app really sends. reference_note (text,
  -- capped) comes from the stock-adjustment modal; previous_quantity and
  -- new_quantity (numbers only) from the size card. Anything else (including the
  -- server-set keys below, and system keys such as transfer_id / dest_shop_name
  -- / sale_id) is dropped, not rejected, so an old queued entry still syncs.
  IF jsonb_typeof(p_movement->'metadata') = 'object' THEN
    SELECT COALESCE(jsonb_object_agg(
             e.key,
             CASE WHEN e.key = 'reference_note' THEN to_jsonb(left(e.value #>> '{}', 500)) ELSE e.value END
           ), '{}'::jsonb)
      INTO v_metadata
      FROM jsonb_each(p_movement->'metadata') AS e
     WHERE (e.key = 'reference_note' AND jsonb_typeof(e.value) = 'string')
        OR (e.key IN ('previous_quantity', 'new_quantity') AND jsonb_typeof(e.value) = 'number');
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

  -- [size-required:begin] A PRODUCT THAT HAS SIZES KEEPS ITS STOCK ON ITS SIZES.
  -- A movement with no variant_id on such a product changed the PARENT's total (a
  -- hidden number the product page ignores while the sizes' quantities stayed
  -- the same), so a restock "worked" and added nothing visible. The caller must
  -- name the size. After the product lock and the replay re-check (an entry that
  -- applied before this rule still replays), before the location is resolved (so a
  -- room-less sized product is told which size, not which location). "Has sizes"
  -- means product_variants rows, the same definition the screens use.
  IF v_variant_id IS NULL AND EXISTS (
    SELECT 1 FROM public.product_variants sz WHERE sz.product_id = v_product_id
  ) THEN
    RAISE EXCEPTION 'Choose which size to adjust: this product has sizes, so stock is changed on a size, not on the product';
  END IF;
  -- [size-required:end]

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

  -- ── Location: always a real room of THIS shop before anything is written ────
  -- (the product and size rows are locked, so the set of level rows cannot
  -- change under us: every stock writer takes the product lock first)
  v_location_id := COALESCE(v_explicit_loc, v_prod_room);
  IF v_explicit_loc IS NULL THEN
    IF v_location_id IS NOT NULL THEN
      -- The product's own default room. Rows written before manage_product
      -- checked its room (20261107190000) may point into another shop.
      IF NOT EXISTS (
        SELECT 1 FROM public.rooms WHERE id = v_location_id AND shop_id = v_shop_id
      ) THEN
        RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
      END IF;
    ELSE
      -- No location sent and no default room: the item's ONLY existing level row
      -- is unambiguous; anything else cannot be resolved without guessing.
      SELECT array_agg(s.room_id)
        INTO v_rooms
        FROM (
          SELECT l.room_id
            FROM public.inventory_levels l
           WHERE l.shop_id = v_shop_id AND l.product_id = v_product_id
             AND l.variant_id IS NOT DISTINCT FROM v_variant_id
           LIMIT 2
        ) s;
      IF v_rooms IS NULL THEN
        RAISE EXCEPTION 'Choose a location for this movement: this item has no default location and no stock location yet';
      ELSIF cardinality(v_rooms) > 1 THEN
        RAISE EXCEPTION 'Choose a location for this movement: this item has stock in more than one location';
      END IF;
      v_location_id := v_rooms[1];
    END IF;
  END IF;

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

    -- A DEFAULTED or DERIVED location is validated too, under the lock; before,
    -- only the CHECK constraint stood between it and negative stock, surfacing
    -- as a raw 23514.
    IF v_explicit_loc IS NULL THEN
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
  -- explicitly, once, below. v_location_id is never NULL here, so the total and
  -- the room-level stock always move together.
  PERFORM set_config('app.skip_level_sync', 'on', true);

  IF v_variant_id IS NOT NULL THEN
    UPDATE public.product_variants SET quantity = v_new_qty WHERE id = v_variant_id;
  ELSE
    UPDATE public.products SET quantity = v_new_qty, updated_at = now() WHERE id = v_product_id;
  END IF;

  PERFORM public.adjust_inventory_level(v_shop_id, v_location_id, v_product_id, v_variant_id, v_quantity);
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
