-- 20261126100000_fail_closed_missing_profile_authorization.sql
--
-- Authorization guards that evaluated to NULL (and were therefore skipped)
-- instead of refusing.
--
-- THE BUG. In PL/pgSQL, "SELECT COALESCE(is_admin, false) INTO v FROM
-- public.profiles WHERE id = auth.uid()" stores NULL in v when the caller has
-- NO profiles row (no row -> SELECT INTO sets the target to NULL, overwriting a
-- ":= false" default; the COALESCE never runs because there is no row). Then
--   IF NOT v_caller_is_admin AND NOT <not a member / not an owner> THEN RAISE
-- is "NULL AND true" = NULL, and IF NULL does not raise. A signed-in user with
-- no profiles row therefore skipped the guard:
--
--   manage_product (20261124100000)   membership guard + every owner-only op
--       (ARCHIVE / RESTORE / DELETE) + the explicit price refusals (their
--       conditions became NULL). -> a user with no profile, not even a member
--       of the shop, could insert, edit, archive, restore or hard-delete
--       products of ANY shop. (The stored price itself stayed protected for
--       such a caller: "CASE WHEN v_can_price ... ELSE price" takes the ELSE
--       branch on NULL. Only the explicit refusal was skipped.)
--   bulk_delete_products (20261028181500)   the owner-only guard
--       -> the same user could hard-delete any shop's products.
--
-- A profiles row is created by the signup trigger, so this needs an auth user
-- whose profile is missing (trigger failure, user created through the admin
-- API, profile removed with the service role). It is not reachable through any
-- client write path found, but the guard must not depend on that.
--
-- setup_owner_shop (060) has the same class of defect without a session:
-- "p_user_id != auth.uid()" is NULL when auth.uid() is NULL, and the function
-- is SECURITY DEFINER with the default PUBLIC execute, so an anonymous call
-- skipped the check and could create a shop owned by any user id and rewrite
-- that user's profile (full_name, shop_id, role).
--
-- THE FIX (nothing else changes; each body is the previous one plus the marked
-- block, byte for byte):
--   * manage_product, bulk_delete_products: right after the profile lookup,
--       v_caller_is_admin := COALESCE(v_caller_is_admin, false);
--     A missing profile means is_admin = false; owners and staff keep exactly
--     the rights their membership gives them and platform admins keep theirs.
--   * setup_owner_shop: refuse when auth.uid() IS NULL, and compare with
--     IS DISTINCT FROM so a NULL can never pass.
--
-- Signatures, SECURITY DEFINER, search_path settings (manage_product:
-- public; the other two have none, as before) and grants are unchanged:
-- CREATE OR REPLACE keeps owner and privileges, and the attributes are
-- restated exactly as in the bodies they replace. Existing rows are not
-- touched. Recovery: forward-fix.
--
-- NOT changed here (reported separately): setup_owner_shop and
-- bulk_delete_products have no SET search_path and keep the default PUBLIC
-- execute privilege; accept_shop_invite compares against a NULL email when
-- unauthenticated but is stopped by shop_members.user_id NOT NULL.

BEGIN;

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
  v_can_price       boolean := false;
  v_current_price   numeric;
  v_new_price       numeric;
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
    v_room_id := (p_product->>'room_id')::uuid;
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

CREATE OR REPLACE FUNCTION public.bulk_delete_products(
  p_shop_id     uuid,
  p_product_ids uuid[]
)
RETURNS uuid[] AS $$
DECLARE
  v_caller_is_admin boolean := false;
  v_caller_is_owner boolean := false;
  v_pid             uuid;
  v_prod_name       text;
  v_prod_sku        text;
  v_deleted_ids     uuid[] := ARRAY[]::uuid[];
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(is_admin, false) INTO v_caller_is_admin
  FROM public.profiles
  WHERE id = auth.uid();

  -- [missing-profile:begin] A caller with NO profiles row makes the SELECT above
  -- return no row, and SELECT ... INTO then stores NULL (it overwrites the
  -- ":= false" default), so "NOT v_caller_is_admin AND ..." became NULL and the
  -- guards below were skipped. A missing profile means is_admin = false.
  v_caller_is_admin := COALESCE(v_caller_is_admin, false);
  -- [missing-profile:end]

  SELECT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = p_shop_id AND user_id = auth.uid() AND role = 'owner'
  ) INTO v_caller_is_owner;

  IF NOT v_caller_is_admin AND NOT v_caller_is_owner THEN
    RAISE EXCEPTION 'Only owners can bulk delete products' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.allow_movement_mutation', 'on', true);

  FOREACH v_pid IN ARRAY p_product_ids LOOP
    SELECT name, sku INTO v_prod_name, v_prod_sku
    FROM public.products
    WHERE id = v_pid AND shop_id = p_shop_id;

    IF v_prod_name IS NOT NULL THEN
      DELETE FROM public.shop_notifications
      WHERE shop_id = p_shop_id
        AND title IN ('Low Stock Alert', 'Stock Out Alert')
        AND (
          message ILIKE '%"' || v_prod_name || '%'
          OR (v_prod_sku IS NOT NULL AND v_prod_sku <> '' AND message ILIKE '%(SKU: ' || v_prod_sku || ')%')
        );
    END IF;

    DELETE FROM public.inventory_levels WHERE product_id = v_pid AND shop_id = p_shop_id;
    DELETE FROM public.inventory_movements WHERE product_id = v_pid AND shop_id = p_shop_id;
    DELETE FROM public.stock_movements WHERE product_id = v_pid AND shop_id = p_shop_id;
    DELETE FROM public.products WHERE id = v_pid AND shop_id = p_shop_id;
    v_deleted_ids := array_append(v_deleted_ids, v_pid);
  END LOOP;

  PERFORM set_config('app.allow_movement_mutation', 'off', true);

  RETURN v_deleted_ids;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.setup_owner_shop(
  p_user_id      uuid,
  p_shop_name    text,
  p_shop_address text,
  p_full_name    text
)
RETURNS uuid AS $$
DECLARE
  v_shop_id   uuid;
  v_max_shops integer;
  v_owned     integer;
BEGIN
  -- [missing-profile:begin] With no session auth.uid() is NULL, so
  -- "p_user_id != auth.uid()" was NULL and the guard was skipped: an anonymous
  -- caller could create a shop owned by ANY user id (this function is SECURITY
  -- DEFINER) and overwrite that user's profile. No session, or a different
  -- user, is refused.
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Cannot setup shop for another user' USING ERRCODE = '42501';
  END IF;
  -- [missing-profile:end]

  -- Enforce plan shop limit (defaults to 1 if no subscription row yet)
  SELECT sp.max_shops INTO v_max_shops
  FROM public.subscriptions s
  JOIN public.subscription_plans sp ON sp.id = s.plan_id
  WHERE s.user_id = auth.uid()
  LIMIT 1;

  v_max_shops := COALESCE(v_max_shops, 1);

  SELECT COUNT(*) INTO v_owned
  FROM public.shop_members
  WHERE user_id = auth.uid() AND role = 'owner';

  IF v_owned >= v_max_shops THEN
    RAISE EXCEPTION 'shop_limit_reached' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.profiles SET full_name = p_full_name WHERE id = p_user_id;

  INSERT INTO public.shops (name, address)
  VALUES (p_shop_name, p_shop_address)
  RETURNING id INTO v_shop_id;

  INSERT INTO public.shop_members (shop_id, user_id, role)
  VALUES (v_shop_id, p_user_id, 'owner');

  UPDATE public.profiles
  SET shop_id = v_shop_id, role = 'owner'
  WHERE id = p_user_id;

  INSERT INTO public.rooms (shop_id, name)
  VALUES (v_shop_id, 'Main Store');

  RETURN v_shop_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMIT;
