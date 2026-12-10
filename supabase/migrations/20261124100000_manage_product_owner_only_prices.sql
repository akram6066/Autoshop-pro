-- 20261124100000_manage_product_owner_only_prices.sql
--
-- manage_product: only an OWNER of the shop (or a platform admin) may set or
-- change a product price. Enforced in the database function; the UI is not
-- trusted.
--
-- Prior definition: 20261107190000_room_aware_pos_sales_and_transfer_hardening.sql
-- section 7 (no later migration redefines it). This body is that one VERBATIM
-- except for: the v_can_price / v_new_price / v_current_price variables, the
-- price gate in INSERT and UPDATE, and the price expression of UPDATE. Signature, return type, SECURITY DEFINER and
-- grants are unchanged (CREATE OR REPLACE keeps the existing EXECUTE grant to
-- authenticated).
--
-- Policy
--   * INSERT: owner / platform admin: any price (unchanged). Staff: only a
--     product WITHOUT a price (price absent, null or 0, i.e. the column default).
--     Any other price is refused with 42501 "Only owners can set prices" and
--     nothing is written (no product, no inventory_levels row). The check does
--     not depend on whether the id already exists, so a replay of a refused
--     call is refused again, and a replay of an accepted call still hits
--     ON CONFLICT (id) DO NOTHING (idempotent, never overwrites a price).
--   * UPDATE: owner / platform admin: any price (unchanged). Staff may change
--     name, sku, category, size, min_stock and room_id. If a staff call carries a
--     price that DIFFERS from the stored one it is refused with 42501 and the
--     whole call is applied to nothing (a rename sent together with a new price
--     changes nothing). Re-sending the stored price is not a change and is
--     accepted (the edit form always sends the whole form). For staff the
--     price column is never assigned, so a stale "current" price in a queued
--     offline edit can never overwrite a price an owner set in the meantime.
--   * ARCHIVE / RESTORE / DELETE: unchanged (owner or platform admin only).
--   * Quantity is still not written by UPDATE (unchanged).
--
-- Platform admins (profiles.is_admin) are treated as owners of every shop, as
-- manage_product already did for ARCHIVE / RESTORE / DELETE and for the
-- membership check. That is only safe when nobody can promote themselves, so
-- this migration refuses to run, changing nothing, while anon or authenticated
-- can still UPDATE profiles.is_admin (apply 20261112120000 first). It also
-- refuses while authenticated can INSERT or UPDATE public.products directly
-- (REST writes would skip this function; 019_revoke_direct_writes.sql removed
-- those grants, verify them read-only on production before deploying).
--
-- NOT changed here (documented, separate task): record_sale still accepts the
-- unit price sent by the client for a sale line, so staff can still sell below
-- the list price. That depends on the discount / override policy, which is not
-- decided yet. Nor are other writers of products.price covered (transfer_stock
-- copies the source price to a destination product; create_product_variants and
-- update_product_variant have their own price rules).
--
-- Offline queue: the app no longer sends or queues a staff price, but entries
-- queued earlier can still carry one. The /api/sync MANAGE_PRODUCT handler
-- replays such a refused entry ONCE without the price (INSERT at price 0, UPDATE
-- keeping the stored price) and logs a warning; the price itself is never
-- applied. Any other 42501 stays a permanent, visible failure.
--
-- Recovery: forward-fix only (re-apply the previous body to relax).

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $pre$
BEGIN
  IF to_regclass('public.profiles') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_attribute
        WHERE attrelid = 'public.profiles'::regclass AND attname = 'is_admin' AND NOT attisdropped
     ) THEN
    RAISE EXCEPTION 'manage_product price gate aborted: public.profiles.is_admin is missing (nothing changed)';
  END IF;

  IF has_column_privilege('anon', 'public.profiles', 'is_admin', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'UPDATE') THEN
    RAISE EXCEPTION 'manage_product price gate aborted: anon or authenticated can still UPDATE profiles.is_admin, so any user could promote themselves to platform admin and set prices (apply 20261112120000_lockdown_profiles_is_admin.sql first; nothing changed)';
  END IF;

  -- The price rule lives in manage_product. It is worthless if a signed-in user
  -- can write public.products straight through the REST API, which skips the
  -- function entirely. 019_revoke_direct_writes.sql removed INSERT / UPDATE from
  -- authenticated; refuse to run while that is not the effective state (table-
  -- level, column-level, PUBLIC and inherited grants all count). anon is not
  -- checked: it still holds Supabase's default table grants, but with no
  -- auth.uid() the products RLS policies match no row, and manage_product
  -- itself refuses an unauthenticated caller.
  IF has_any_column_privilege('authenticated', 'public.products', 'INSERT')
     OR has_any_column_privilege('authenticated', 'public.products', 'UPDATE') THEN
    RAISE EXCEPTION 'manage_product price gate aborted: authenticated can still INSERT or UPDATE public.products directly, which bypasses the price rule (re-apply the REVOKE from 019_revoke_direct_writes.sql: REVOKE INSERT, UPDATE, DELETE ON public.products FROM authenticated; nothing changed)';
  END IF;
END
$pre$;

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

COMMIT;
