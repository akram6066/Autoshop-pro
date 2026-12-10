-- ─────────────────────────────────────────────────────────────────────────────
-- 20261212100000_owner_cross_shop_stock_transfers.sql
--
-- Lets the OWNER of two shops move stock from one to the other again.
--
-- 20261130120000 blocked every transfer into a different shop to close a real
-- hole: a staff member of shop A created a shop of their own (becoming ITS owner)
-- and moved A's stock into it, because the old rule only asked for membership of
-- the destination. This restores the feature with a rule that closes that hole:
--
--   * a transfer inside the source product's own shop is unchanged;
--   * a transfer into ANOTHER shop requires role = 'owner' in BOTH shops. The
--     thief in the finding owns only the destination, so is still refused with
--     the same SQLSTATE 42501 'Not authorized for destination shop'. Staff,
--     members of only one of the two shops and non-members stay refused.
--   * the rule is checked before anything is locked, read or written, and again
--     under the lock (ownership could be revoked meanwhile).
--
-- The inter-shop mechanics (destination product created from the source when it
-- has no matching SKU, variants, per-location levels, paired TRANSFER_OUT /
-- TRANSFER_IN ledger rows, an 'Incoming Transfer' notification to the destination
-- shop) are those of 20261107190000 section 6, adapted to today's tables. The
-- legacy stock_movements rows that version wrote are not written: the same-shop
-- path stopped writing them in 20261130120000 and the inventory ledger is the
-- record. Plan limits and suspension guards still fire on the destination
-- (triggers), so a full destination shop refuses a new product as usual.
--
-- Everything else in the function is exactly what production runs today
-- (including the 'adjust_stock' permission gate added by 20261210100000).
-- Signature, SECURITY DEFINER, search_path and grants are unchanged.
-- Rollback: supabase/rollbacks/20261212100000_owner_cross_shop_stock_transfers_rollback.sql
-- Atomic: one transaction; a failure leaves the previous function in place.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.transfer_stock does not exist (nothing changed)';
  END IF;
  IF to_regprocedure('public.has_shop_permission(uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.has_shop_permission does not exist; run 20261210100000 first (nothing changed)';
  END IF;
  IF to_regclass('public.shop_notifications') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.shop_notifications does not exist (nothing changed)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.transfer_stock(
  p_transfer_id uuid, p_source_product_id uuid, p_variant_id uuid, p_from_room_id uuid,
  p_dest_shop_id uuid, p_dest_room_id uuid, p_quantity integer,
  p_reason text DEFAULT NULL::text, p_transfer_date timestamp with time zone DEFAULT NULL::timestamp with time zone
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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

  -- cross-shop (owner of both shops) only
  v_cross          boolean;
  v_dst_shop_name  text;
  v_category       text;
  v_min_stock      integer;
  v_price          numeric(12,2);
  v_size           text;
  v_prod_qty       integer;
  v_var_price      numeric(12,2);
  v_var_min        integer;
  v_var_qty        integer;
  v_dest_product   uuid;
  v_dest_variant   uuid;
  v_dest_qty       integer;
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

  -- DESTINATION RULE. A transfer inside the source product's own shop needs no
  -- extra check. A transfer INTO ANOTHER shop is allowed only when the caller is
  -- the OWNER of BOTH shops (role 'owner' in shop_members for each). Membership
  -- alone, or being staff in either shop, never authorizes it: that was the hole
  -- closed by 20261130120000 (a staff member created a shop of their own and moved
  -- stock into it; creating a shop makes you ITS owner but not the source's).
  -- IS DISTINCT FROM / the NULL test refuse a NULL or forged destination.
  -- Nothing is locked, read or written before this point.
  IF p_dest_shop_id IS NULL THEN
    RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
  END IF;
  v_cross := p_dest_shop_id <> v_src_shop;
  IF v_cross THEN
    IF NOT (
      EXISTS (SELECT 1 FROM public.shop_members m
               WHERE m.shop_id = v_src_shop AND m.user_id = v_user AND m.role = 'owner')
      AND EXISTS (SELECT 1 FROM public.shop_members m
               WHERE m.shop_id = p_dest_shop_id AND m.user_id = v_user AND m.role = 'owner')
    ) THEN
      RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Lock source product row (the shop was authorized above; scope to it)
  SELECT shop_id, room_id, sku, name, COALESCE(is_archived, false),
         category, min_stock, price, size, quantity
    INTO v_src_shop, v_src_room, v_sku, v_name, v_is_archived,
         v_category, v_min_stock, v_price, v_size, v_prod_qty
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

  IF v_cross AND NOT EXISTS (
    SELECT 1 FROM public.shop_members
     WHERE shop_id = p_dest_shop_id AND user_id = v_user AND role = 'owner'
  ) THEN
    RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
  END IF;

  IF NOT public.has_shop_permission(v_src_shop, 'adjust_stock') THEN
    RAISE EXCEPTION 'You do not have permission to transfer stock' USING ERRCODE = '42501';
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

  IF v_src_room = p_dest_room_id THEN
    RAISE EXCEPTION 'Source and destination location are the same';
  END IF;

  SELECT name INTO v_shop_name FROM public.shops WHERE id = v_src_shop;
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

  -- ── Cross-shop transfer (owner of both shops) ──────────────────────────────
  IF v_cross THEN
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
      v_shop_name, v_dst_shop_name, v_src_room_name, v_dst_room_name
    );

    -- The per-room levels are adjusted explicitly below; stop the product/variant
    -- triggers from also redistributing the totals this function updates itself.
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

      SELECT quantity INTO v_dest_qty FROM public.products WHERE id = v_dest_product;
      UPDATE public.products SET quantity = quantity + p_quantity, updated_at = now() WHERE id = v_dest_product;
    END IF;

    PERFORM public.adjust_inventory_level(v_src_shop,     v_src_room,     p_source_product_id, p_variant_id,   -p_quantity);
    PERFORM public.adjust_inventory_level(p_dest_shop_id, p_dest_room_id, v_dest_product,      v_dest_variant,  p_quantity);

    -- Paired ledger record 1: TRANSFER_OUT in the source shop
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
        'from_shop_name', v_shop_name,
        'dest_shop_name', v_dst_shop_name,
        'from_room_name', v_src_room_name,
        'to_room_name', v_dst_room_name
      ),
      'transfer_out:' || p_transfer_id::text
    ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    -- Paired ledger record 2: TRANSFER_IN in the destination shop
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
        'from_shop_name', v_shop_name,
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
        || ' from ' || v_shop_name || ' (' || v_src_room_name || ') into ' || v_dst_room_name
        || '. New stock: ' || (COALESCE(v_dest_qty, 0) + p_quantity)
    );

    PERFORM set_config('app.skip_level_sync', 'off', true);
    RETURN v_dest_product;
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
END $function$;

REVOKE ALL ON FUNCTION public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz) TO authenticated, service_role;

COMMIT;
