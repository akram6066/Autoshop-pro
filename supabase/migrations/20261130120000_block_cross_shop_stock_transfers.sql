-- ─────────────────────────────────────────────────────────────────────────────
-- 20261130120000_block_cross_shop_stock_transfers.sql
--
-- Stock can only be transferred between locations (rooms) of ONE shop.
--
-- Finding (security audit): a staff member of shop A created another shop (and
-- so became its owner) and moved stock from A into it. transfer_stock only
-- required the caller to be a MEMBER of the destination shop, and any role in
-- any shop satisfied that, so a shop the attacker made themselves was enough.
--
-- Fix, enforced here in the database function (the only write path: the client
-- roles have no direct privilege on the stock or transfer tables, and
-- execute_inventory_transfer is a SECURITY INVOKER wrapper around this
-- function, so it inherits the rule):
--
--   * the destination shop must be the source product's own shop, otherwise
--     SQLSTATE 42501 'Not authorized for destination shop'. The message is the
--     one a non-member already got, so the response says nothing about which
--     shops exist or who belongs to them, and the sync layer already shows it
--     as a permanent refusal (never retried).
--   * the check sits AFTER the caller is authorized against the source product's
--     shop (so a foreign or missing product still gets the identical
--     'Source product not found') and AFTER the idempotent-replay fast path
--     (so a cross-shop transfer applied before this fix, replayed by its own
--     creator from an offline queue, still returns its stored result and moves
--     nothing), and BEFORE any lock, read of stock or write.
--   * the inter-shop branch is removed: it could not be reached any more.
--
-- Unchanged: the same-shop room move (levels, paired TRANSFER_OUT / TRANSFER_IN
-- ledger rows, stock_transfers / stock_transfer_items rows, creator-scoped
-- idempotency, archived / variant / stock checks), the signature, SECURITY
-- DEFINER, owner and grants. preview_stock_transfer (read only), the legacy
-- execute_inventory_transfer wrapper and the historic stock_transfers rows are
-- not touched.
--
-- search_path: the previous definition pinned `public`, which still searches
-- pg_temp FIRST for relations. The established policy for SECURITY DEFINER
-- functions (20261126110000, section 2/2b, and every definer function written
-- since) is `public, pg_temp`, pg_temp LAST. This definition follows it, so a
-- caller-created temp table can never shadow a table this function names. It
-- is strictly stronger than before; nothing is weakened.
--
-- Not covered here, on purpose: a central warehouse or company-level transfer
-- between shops is a separate, explicitly authorized feature, not this fix.
--
-- Prior definition: 20261107190000_room_aware_pos_sales_and_transfer_hardening.sql
-- (section 6). That file must have run first, which its timestamp guarantees.
-- Atomic: one transaction; a failure leaves the previous function in place.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 0. Preconditions: fail closed, change nothing ────────────────────────────
DO $$
DECLARE
  v_rel text;
BEGIN
  IF to_regprocedure('public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) does not exist (nothing changed)';
  END IF;
  IF to_regprocedure('public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer) does not exist (nothing changed)';
  END IF;
  FOREACH v_rel IN ARRAY ARRAY[
    'public.products', 'public.product_variants', 'public.rooms', 'public.shops',
    'public.shop_members', 'public.inventory_levels', 'public.inventory_movements',
    'public.stock_transfers', 'public.stock_transfer_items'
  ] LOOP
    IF to_regclass(v_rel) IS NULL THEN
      RAISE EXCEPTION 'Precondition failed: % does not exist (nothing changed)', v_rel;
    END IF;
  END LOOP;
END $$;

-- ─── 1. transfer_stock: same-shop only ────────────────────────────────────────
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
SET search_path = public, pg_temp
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
  v_is_archived    boolean;
  v_has_variants   boolean;

  v_var_size       text;
  v_var_sku        text;

  v_shop_name      text;
  v_src_room_name  text;
  v_dst_room_name  text;

  v_level_qty      integer;
  v_dest_level_qty integer;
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
  -- This runs BEFORE the same-shop rule below on purpose: a transfer that was
  -- already applied (including a cross-shop one made before the rule existed)
  -- is returned as stored and moves nothing.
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

  -- SAME-SHOP RULE. Stock can only move between locations of the source
  -- product's own shop. Being a member of some OTHER shop (including one the
  -- caller created) never authorizes a transfer into it. IS DISTINCT FROM so a
  -- NULL or forged destination is refused too. Nothing is locked, read or
  -- written before this point that a refusal would have to undo.
  IF p_dest_shop_id IS DISTINCT FROM v_src_shop THEN
    RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
  END IF;

  -- Lock source product row (the shop was authorized above; scope to it)
  SELECT shop_id, room_id, sku, name, COALESCE(is_archived, false)
    INTO v_src_shop, v_src_room, v_sku, v_name, v_is_archived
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

  v_src_room := COALESCE(p_from_room_id, v_src_room);
  IF v_src_room IS NULL THEN
    RAISE EXCEPTION 'Choose the location to transfer from';
  END IF;
  SELECT name INTO v_src_room_name FROM public.rooms WHERE id = v_src_room AND shop_id = v_src_shop;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source location does not belong to the source shop';
  END IF;
  SELECT name INTO v_dst_room_name FROM public.rooms WHERE id = p_dest_room_id AND shop_id = v_src_shop;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Destination location does not belong to the destination shop';
  END IF;

  IF v_src_room = p_dest_room_id THEN
    RAISE EXCEPTION 'Source and destination location are the same';
  END IF;

  SELECT name INTO v_shop_name FROM public.shops WHERE id = v_src_shop;

  v_has_variants := EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = p_source_product_id);

  IF p_variant_id IS NOT NULL THEN
    SELECT size, sku
      INTO v_var_size, v_var_sku
      FROM public.product_variants
     WHERE id = p_variant_id AND product_id = p_source_product_id
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant not found for this product';
    END IF;
  ELSIF v_has_variants THEN
    RAISE EXCEPTION 'Choose which variant to transfer';
  END IF;

  -- ── Same-shop location transfer ────────────────────────────────────────────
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
    p_transfer_id, v_src_shop, v_src_shop, v_src_room, p_dest_room_id, v_user, v_reason, v_date,
    v_shop_name, v_shop_name, v_src_room_name, v_dst_room_name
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
END $$;

-- Grants exactly as before (CREATE OR REPLACE keeps them; restated so this file
-- alone documents and re-asserts the final privileges). Nothing is widened.
REVOKE ALL ON FUNCTION public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) TO authenticated, service_role;

COMMIT;
