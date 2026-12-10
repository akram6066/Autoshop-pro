-- ─────────────────────────────────────────────────────────────────────────────
-- 20261130160000_require_room_for_new_stock.sql
--
-- manage_product INSERT: a product can no longer be created with stock and no
-- room.
-- Prior definition: 20261126100000_fail_closed_missing_profile_authorization.sql;
-- every rule of it is carried verbatim (owner-only prices, the missing-profile
-- fail-closed block, cross-shop id conflict, room ownership, ...).
--
-- THE INVARIANT (reconcile_inventory_levels, 20261004130000): for every product
-- without sizes, products.quantity = SUM(inventory_levels.quantity).
--
-- PROBLEM (measured on the real chain): INSERT with quantity 5 and no room
-- stored total 5 and ZERO room rows, because trg_products_to_levels writes a
-- level only IF NEW.room_id IS NOT NULL. Reachable by any direct RPC call, an old
-- client, or a queued MANAGE_PRODUCT entry; the current UI cannot send it (the
-- new-product page disables Save while no location is chosen, and the import
-- returns early). A room_id of '' (the duplicate-size path can send one when a
-- shop has no locations) raised a raw 'invalid input syntax for type uuid'.
--
-- RULE: when a NEW product is inserted with quantity > 0, room_id must be present
-- and belong to the shop (already enforced). Otherwise: permanent
-- 'Choose a location for this product: stock needs a location'. A product with
-- no stock may still have no room (the room stays optional). No room is invented.
--   * a replay of an insert that already applied is NOT re-validated;
--   * '' is treated as no room (UPDATE too), so it gets the clear message;
--   * a negative quantity gets a clear 'Invalid product: ...' (was a raw CHECK).
--
-- Also: search_path moves from 'public' to 'public, pg_temp' (pg_temp last), the
-- policy for SECURITY DEFINER functions since 20261126110000; every relation in
-- the body is schema-qualified, so behaviour is unchanged and protection is
-- stronger. Signature, owner and grants are unchanged (restated below).
--
-- NOT changed: UPDATE never writes a quantity. Existing rows are not touched.
-- Forward-only; atomic; a failure leaves the previous function in place.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 0. Preconditions: fail closed, change nothing ────────────────────────────
DO $pre$
DECLARE
  v_src text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.manage_product(text, jsonb)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.manage_product(text, jsonb) does not exist (nothing changed)';
  END IF;
  IF position('Only owners can set prices' IN v_src) = 0 OR position('[missing-profile:begin]' IN v_src) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: public.manage_product is not the 20261126100000 definition; apply 20261124100000 and 20261126100000 first (nothing changed)';
  END IF;
  IF to_regclass('public.products') IS NULL OR to_regclass('public.rooms') IS NULL
     OR to_regclass('public.profiles') IS NULL OR to_regclass('public.shop_members') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: products / rooms / profiles / shop_members are required (nothing changed)';
  END IF;
END
$pre$;

-- ─── 1. manage_product ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.manage_product(
  p_op text, -- 'INSERT' | 'UPDATE' | 'DELETE' | 'ARCHIVE' | 'RESTORE'
  p_product jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product_id      uuid;
  v_shop_id         uuid;
  v_caller_is_admin boolean := false;
  v_caller_is_owner boolean := false;
  v_can_price       boolean := false;
  v_current_price   numeric;
  v_new_price       numeric;
  v_prod_name       text;
  v_prod_sku        text;
  v_room_id         uuid;
  v_qty             integer;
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

  -- [missing-profile:begin] A caller with NO profiles row makes the SELECT above
  -- return no row, and SELECT ... INTO then stores NULL (it overwrites the
  -- ":= false" default), so "NOT v_caller_is_admin AND ..." became NULL and the
  -- guards below were skipped. A missing profile means is_admin = false.
  v_caller_is_admin := COALESCE(v_caller_is_admin, false);
  -- [missing-profile:end]

  -- Check if caller is owner in shop_members
  SELECT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid() AND role = 'owner'
  ) INTO v_caller_is_owner;

  v_can_price := v_caller_is_admin OR v_caller_is_owner;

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
    -- An empty string is "no room" (it used to raise a raw invalid-uuid error).
    v_room_id := NULLIF(btrim(p_product->>'room_id'), '')::uuid;
    IF v_room_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.rooms
      WHERE id = v_room_id AND shop_id = v_shop_id
    ) THEN
      RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
    END IF;

    -- Price (JSON null and an absent key both read as NULL = "not provided").
    v_new_price := (p_product->>'price')::numeric;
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

    -- [room-required:begin] STOCK NEEDS A LOCATION. A product created with a
    -- quantity and no room had a total and NO room-level row (the insert trigger
    -- only writes a level when it has a room), so products.quantity differed from
    -- the sum of its locations from birth. The room itself was already checked
    -- above (it must belong to THIS shop). A product with no stock may still have
    -- no room. A replay of an insert that already applied (same id, same shop) is
    -- judged by what was stored, never re-validated, so a queued entry that
    -- succeeded before this rule still replays as a success.
    IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_product_id) THEN
      v_qty := COALESCE((p_product->>'quantity')::integer, 0);
      IF v_qty < 0 THEN
        RAISE EXCEPTION 'Invalid product: quantity cannot be negative';
      END IF;
      IF v_qty > 0 AND v_room_id IS NULL THEN
        RAISE EXCEPTION 'Choose a location for this product: stock needs a location';
      END IF;
    END IF;
    -- [room-required:end]

    -- Only an owner (or platform admin) may create a product with a price.
    -- Independent of any existing row, so a replay is judged the same way.
    IF NOT v_can_price AND COALESCE(v_new_price, 0) <> 0 THEN
      RAISE EXCEPTION 'Only owners can set prices' USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.products (
      id, shop_id, room_id, name, sku, category, quantity, min_stock, price, size, is_archived
    )
    VALUES (
      v_product_id, v_shop_id, v_room_id,
      p_product->>'name', p_product->>'sku', p_product->>'category',
      COALESCE((p_product->>'quantity')::integer, 0),
      COALESCE((p_product->>'min_stock')::integer, 5),
      COALESCE(v_new_price, 0),
      p_product->>'size',
      false
    )
    ON CONFLICT (id) DO NOTHING;

  ELSIF p_op = 'UPDATE' THEN
    -- Staff may not CHANGE the price. Lock the row so the comparison cannot go
    -- stale against a concurrent owner re-price, then refuse before any write.
    IF NOT v_can_price AND v_new_price IS NOT NULL THEN
      SELECT price INTO v_current_price
      FROM public.products
      WHERE id = v_product_id AND shop_id = v_shop_id
      FOR UPDATE;

      IF FOUND AND v_new_price IS DISTINCT FROM v_current_price THEN
        RAISE EXCEPTION 'Only owners can change prices' USING ERRCODE = '42501';
      END IF;
    END IF;

    UPDATE public.products
    SET
      room_id = COALESCE(v_room_id, room_id),
      name = COALESCE(p_product->>'name', name),
      sku = COALESCE(p_product->>'sku', sku),
      category = COALESCE(p_product->>'category', category),
      min_stock = COALESCE((p_product->>'min_stock')::integer, min_stock),
      -- Staff never assign price (see header): only owner / platform admin.
      price = CASE WHEN v_can_price THEN COALESCE(v_new_price, price) ELSE price END,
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

-- Grants exactly as 20261126110000 left them.
REVOKE EXECUTE ON FUNCTION public.manage_product(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manage_product(text, jsonb) TO authenticated, service_role;

COMMIT;
