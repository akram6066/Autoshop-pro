-- ─────────────────────────────────────────────────────────────────────────────
-- 20261213100000_shop_transfer_requests.sql
--
-- Cross-shop stock transfers that the DESTINATION shop must approve.
--
-- Today (20261212100000) a transfer into another shop executes at once and only
-- an owner of BOTH shops may do it. This adds a second, approval-based path
-- that staff can use too, without touching transfer_stock():
--
--   request_shop_transfer   a member of the SOURCE shop with 'adjust_stock'
--                           files a request. NO stock moves. The destination
--                           shop gets a notification.
--   approve_shop_transfer   the destination's owner, or a member holding the new
--                           'approve_transfers' permission, picks the receiving
--                           room and approves. The stock moves in ONE transaction
--                           (same mechanics and paired TRANSFER_OUT / TRANSFER_IN
--                           ledger rows as the owner path). Stock is re-checked
--                           at approval time.
--   reject_shop_transfer    destination approver refuses (reason kept).
--   cancel_shop_transfer    the requester, or the source shop's owner, withdraws
--                           a request that is still pending.
--   list_transfer_destinations  the shops a caller may send to.
--
-- THE HOLE STAYS CLOSED. 20261130120000 blocked a staff member of shop A from
-- creating shop X (becoming X's owner) and moving A's stock into it. Here a
-- request is only accepted when some user is an OWNER of BOTH the source and the
-- destination shop (public.shops_share_owner). The thief owns X but not A, and
-- A's owner does not own X, so the request is refused before anything is stored.
-- A staff member cannot approve their own request; only an owner of the
-- destination may approve a request they filed themselves.
--
-- Tracking. Every request is a permanent row (who asked, when, who decided,
-- when, the note, the final status) with name snapshots, so the owner of either
-- shop sees the whole trail. Rows are written only by the functions above.
--
-- Permission. New key 'approve_transfers', default OFF (an owner always has it).
--
-- Atomic: one transaction; a failure leaves everything as it was.
-- Rollback: supabase/rollbacks/20261213100000_shop_transfer_requests_rollback.sql
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.has_shop_permission(uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.has_shop_permission missing (nothing changed)';
  END IF;
  IF to_regprocedure('public.adjust_inventory_level(uuid, uuid, uuid, uuid, integer)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.adjust_inventory_level missing (nothing changed)';
  END IF;
  IF to_regclass('public.stock_transfers') IS NULL
     OR to_regclass('public.stock_transfer_items') IS NULL
     OR to_regclass('public.shop_notifications') IS NULL
     OR to_regclass('public.inventory_levels') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: transfer / notification / level tables missing (nothing changed)';
  END IF;
END $$;

-- ─── 1. The new permission key (default OFF) ────────────────────────────────

CREATE OR REPLACE FUNCTION public.staff_permission_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT ARRAY[
    'void_sales',
    'manage_products',
    'manage_prices',
    'manage_purchases',
    'adjust_stock',
    'process_returns',
    'delete_customers',
    'view_reports',
    'approve_transfers'
  ]::text[]
$$;

-- ─── 2. The audit table ──────────────────────────────────────────────────────

CREATE TABLE public.shop_transfer_requests (
  id                    uuid PRIMARY KEY,
  from_shop_id          uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  to_shop_id            uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  source_product_id     uuid REFERENCES public.products(id) ON DELETE SET NULL,
  variant_id            uuid REFERENCES public.product_variants(id) ON DELETE SET NULL,
  from_room_id          uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  quantity              integer NOT NULL CHECK (quantity > 0),
  reason                text NOT NULL,
  status                text NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  requested_by          uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  requested_at          timestamptz NOT NULL DEFAULT now(),
  decided_by            uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at            timestamptz,
  decision_note         text,
  dest_room_id          uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  -- name snapshots: the trail stays readable if a product / room is later renamed or deleted
  product_name          text NOT NULL,
  variant_size          text,
  sku                   text,
  from_shop_name        text NOT NULL,
  to_shop_name          text NOT NULL,
  from_room_name        text NOT NULL,
  dest_room_name        text,
  CONSTRAINT shop_transfer_requests_different_shops CHECK (from_shop_id <> to_shop_id),
  CONSTRAINT shop_transfer_requests_decided_consistent CHECK (
    (status = 'pending' AND decided_at IS NULL)
    OR (status <> 'pending' AND decided_at IS NOT NULL)
  )
);

CREATE INDEX idx_shop_transfer_requests_to_shop   ON public.shop_transfer_requests (to_shop_id, status, requested_at DESC);
CREATE INDEX idx_shop_transfer_requests_from_shop ON public.shop_transfer_requests (from_shop_id, requested_at DESC);
CREATE INDEX idx_shop_transfer_requests_requester ON public.shop_transfer_requests (requested_by, requested_at DESC);

ALTER TABLE public.shop_transfer_requests ENABLE ROW LEVEL SECURITY;

-- Read only: the requester, an owner of either shop, or a destination approver.
-- There is deliberately NO insert / update / delete policy: only the functions below write.
CREATE POLICY shop_transfer_requests_select
  ON public.shop_transfer_requests FOR SELECT TO authenticated
  USING (
    requested_by = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.shop_members m
       WHERE m.user_id = auth.uid()
         AND m.role = 'owner'
         AND m.shop_id IN (from_shop_id, to_shop_id)
    )
    OR public.has_shop_permission(to_shop_id, 'approve_transfers')
  );

REVOKE ALL ON TABLE public.shop_transfer_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.shop_transfer_requests TO authenticated;
GRANT ALL ON TABLE public.shop_transfer_requests TO service_role;

-- ─── 3. Same-owner rule ──────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.shops_share_owner(p_a uuid, p_b uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p_a IS NOT NULL AND p_b IS NOT NULL AND p_a <> p_b AND EXISTS (
    SELECT 1
      FROM public.shop_members x
      JOIN public.shop_members y ON y.user_id = x.user_id
     WHERE x.shop_id = p_a AND x.role = 'owner'
       AND y.shop_id = p_b AND y.role = 'owner'
  )
$$;

REVOKE ALL ON FUNCTION public.shops_share_owner(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shops_share_owner(uuid, uuid) TO service_role;

-- Shops a member of p_shop_id may send stock to (id + name only).
CREATE OR REPLACE FUNCTION public.list_transfer_destinations(p_shop_id uuid)
RETURNS TABLE (id uuid, name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members m WHERE m.shop_id = p_shop_id AND m.user_id = auth.uid()
  ) OR NOT public.has_shop_permission(p_shop_id, 'adjust_stock') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT s.id, s.name::text
      FROM public.shops s
     WHERE s.id <> p_shop_id
       AND s.deleted_at IS NULL
       AND public.shops_share_owner(p_shop_id, s.id)
     ORDER BY s.name;
END;
$$;

REVOKE ALL ON FUNCTION public.list_transfer_destinations(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_transfer_destinations(uuid) TO authenticated, service_role;

-- ─── 4. Request ──────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.request_shop_transfer(
  p_request_id        uuid,
  p_source_product_id uuid,
  p_variant_id        uuid,
  p_from_room_id      uuid,
  p_dest_shop_id      uuid,
  p_quantity          integer,
  p_reason            text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user          uuid := auth.uid();
  v_reason        text;
  v_src_shop      uuid;
  v_src_room      uuid;
  v_name          text;
  v_sku           text;
  v_archived      boolean;
  v_has_variants  boolean;
  v_var_size      text;
  v_var_sku       text;
  v_from_shop_nm  text;
  v_to_shop_nm    text;
  v_room_nm       text;
  v_level_qty     integer;
  v_ex_shop       uuid;
  v_ex_user       uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'A request id is required';
  END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Transfer quantity must be greater than 0';
  END IF;
  v_reason := COALESCE(NULLIF(btrim(p_reason), ''), 'Stock transfer');
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Reason is too long (max 500 characters)';
  END IF;

  -- Authorization first: the source shop is the product's shop and the caller must belong to it.
  SELECT p.shop_id INTO v_src_shop
    FROM public.products p
   WHERE p.id = p_source_product_id
     AND EXISTS (SELECT 1 FROM public.shop_members m WHERE m.shop_id = p.shop_id AND m.user_id = v_user);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source product not found';
  END IF;

  -- Idempotent replay: same shop AND same creator returns; anyone else is a conflict.
  SELECT from_shop_id, requested_by INTO v_ex_shop, v_ex_user
    FROM public.shop_transfer_requests WHERE id = p_request_id;
  IF FOUND THEN
    IF v_ex_shop = v_src_shop AND v_ex_user = v_user THEN
      RETURN p_request_id;
    END IF;
    RAISE EXCEPTION 'Sync conflict: this request id is already used by another shop or user.'
      USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  IF NOT public.has_shop_permission(v_src_shop, 'adjust_stock') THEN
    RAISE EXCEPTION 'You do not have permission to transfer stock' USING ERRCODE = '42501';
  END IF;

  -- The destination must be a shop whose owner also owns the source shop.
  IF p_dest_shop_id IS NULL OR NOT public.shops_share_owner(v_src_shop, p_dest_shop_id) THEN
    RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
  END IF;

  SELECT name, sku, COALESCE(is_archived, false), room_id
    INTO v_name, v_sku, v_archived, v_src_room
    FROM public.products
   WHERE id = p_source_product_id AND shop_id = v_src_shop;
  IF v_archived THEN
    RAISE EXCEPTION 'Cannot transfer an archived product';
  END IF;

  v_src_room := COALESCE(p_from_room_id, v_src_room);
  IF v_src_room IS NULL THEN
    RAISE EXCEPTION 'Choose the location to transfer from';
  END IF;
  SELECT name INTO v_room_nm FROM public.rooms WHERE id = v_src_room AND shop_id = v_src_shop;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source location does not belong to the source shop';
  END IF;

  v_has_variants := EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = p_source_product_id);
  IF p_variant_id IS NOT NULL THEN
    SELECT size, sku INTO v_var_size, v_var_sku
      FROM public.product_variants
     WHERE id = p_variant_id AND product_id = p_source_product_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant not found for this product';
    END IF;
  ELSIF v_has_variants THEN
    RAISE EXCEPTION 'Choose which variant to transfer';
  END IF;

  -- Not a reservation: only refuses a request that could not be met right now.
  SELECT quantity INTO v_level_qty
    FROM public.inventory_levels
   WHERE shop_id = v_src_shop AND room_id = v_src_room
     AND product_id = p_source_product_id
     AND variant_id IS NOT DISTINCT FROM p_variant_id;
  IF v_level_qty IS NULL OR v_level_qty < p_quantity THEN
    RAISE EXCEPTION 'Insufficient stock in "%" (available: %)', v_room_nm, COALESCE(v_level_qty, 0);
  END IF;

  SELECT name INTO v_from_shop_nm FROM public.shops WHERE id = v_src_shop;
  SELECT name INTO v_to_shop_nm   FROM public.shops WHERE id = p_dest_shop_id;

  INSERT INTO public.shop_transfer_requests (
    id, from_shop_id, to_shop_id, source_product_id, variant_id, from_room_id,
    quantity, reason, requested_by,
    product_name, variant_size, sku, from_shop_name, to_shop_name, from_room_name
  ) VALUES (
    p_request_id, v_src_shop, p_dest_shop_id, p_source_product_id, p_variant_id, v_src_room,
    p_quantity, v_reason, v_user,
    v_name, v_var_size, COALESCE(v_var_sku, v_sku), v_from_shop_nm, v_to_shop_nm, v_room_nm
  );

  INSERT INTO public.shop_notifications (shop_id, title, message)
  VALUES (
    p_dest_shop_id,
    'Transfer awaiting approval',
    v_from_shop_nm || ' wants to send ' || p_quantity || ' units of ' || v_name
      || CASE WHEN COALESCE(v_var_size, '') <> '' THEN ' (Size: ' || v_var_size || ')' ELSE '' END
      || '. Open Transfers to approve or reject it.'
  );

  RETURN p_request_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.request_shop_transfer(uuid, uuid, uuid, uuid, uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_shop_transfer(uuid, uuid, uuid, uuid, uuid, integer, text) TO authenticated, service_role;

-- ─── 5. Approve (moves the stock) ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.approve_shop_transfer(
  p_request_id   uuid,
  p_dest_room_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user           uuid := auth.uid();
  v_now            timestamptz := now();
  r                public.shop_transfer_requests%ROWTYPE;
  v_dest_is_owner  boolean;

  v_src_room       uuid;
  v_sku            text;
  v_name           text;
  v_archived       boolean;
  v_category       text;
  v_min_stock      integer;
  v_price          numeric(12,2);
  v_size           text;
  v_has_variants   boolean;

  v_var_size       text;
  v_var_sku        text;
  v_var_price      numeric(12,2);
  v_var_min        integer;

  v_src_room_name  text;
  v_dst_room_name  text;
  v_level_qty      integer;
  v_dest_product   uuid;
  v_dest_variant   uuid;
  v_dest_qty       integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO r FROM public.shop_transfer_requests WHERE id = p_request_id FOR UPDATE;
  -- Not found and not-allowed look the same (no existence oracle).
  IF NOT FOUND OR NOT public.has_shop_permission(r.to_shop_id, 'approve_transfers') THEN
    RAISE EXCEPTION 'Transfer request not found' USING ERRCODE = '42501';
  END IF;

  v_dest_is_owner := EXISTS (
    SELECT 1 FROM public.shop_members m
     WHERE m.shop_id = r.to_shop_id AND m.user_id = v_user AND m.role = 'owner'
  );
  -- Nobody but an owner of the destination approves their own request.
  IF r.requested_by = v_user AND NOT v_dest_is_owner THEN
    RAISE EXCEPTION 'You cannot approve a transfer you requested yourself' USING ERRCODE = '42501';
  END IF;

  IF r.status = 'approved' AND r.decided_by = v_user THEN
    -- idempotent replay of this approver's own approval
    SELECT COALESCE(dest_product_id, product_id) INTO v_dest_product
      FROM public.stock_transfer_items WHERE transfer_id = r.id LIMIT 1;
    RETURN v_dest_product;
  END IF;
  IF r.status <> 'pending' THEN
    RAISE EXCEPTION 'This transfer was already %', r.status USING ERRCODE = '22023';
  END IF;

  -- Defence in depth: the owner relationship must still hold at approval time.
  IF NOT public.shops_share_owner(r.from_shop_id, r.to_shop_id) THEN
    RAISE EXCEPTION 'Not authorized for destination shop' USING ERRCODE = '42501';
  END IF;

  IF r.source_product_id IS NULL OR r.from_room_id IS NULL THEN
    RAISE EXCEPTION 'The product or location of this request no longer exists';
  END IF;

  SELECT name INTO v_dst_room_name FROM public.rooms WHERE id = p_dest_room_id AND shop_id = r.to_shop_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Destination location does not belong to the destination shop';
  END IF;
  SELECT name INTO v_src_room_name FROM public.rooms WHERE id = r.from_room_id AND shop_id = r.from_shop_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source location does not belong to the source shop';
  END IF;
  v_src_room := r.from_room_id;

  SELECT sku, name, COALESCE(is_archived, false), category, min_stock, price, size
    INTO v_sku, v_name, v_archived, v_category, v_min_stock, v_price, v_size
    FROM public.products
   WHERE id = r.source_product_id AND shop_id = r.from_shop_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source product not found';
  END IF;
  IF v_archived THEN
    RAISE EXCEPTION 'Cannot transfer an archived product';
  END IF;

  v_has_variants := EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = r.source_product_id);
  IF r.variant_id IS NOT NULL THEN
    SELECT size, sku, price, min_stock
      INTO v_var_size, v_var_sku, v_var_price, v_var_min
      FROM public.product_variants
     WHERE id = r.variant_id AND product_id = r.source_product_id
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant not found for this product';
    END IF;
  ELSIF v_has_variants THEN
    RAISE EXCEPTION 'Choose which variant to transfer';
  END IF;

  -- Stock is re-checked now: it may have been sold since the request was made.
  SELECT quantity INTO v_level_qty
    FROM public.inventory_levels
   WHERE shop_id = r.from_shop_id AND room_id = v_src_room
     AND product_id = r.source_product_id
     AND variant_id IS NOT DISTINCT FROM r.variant_id
   FOR UPDATE;
  IF v_level_qty IS NULL OR v_level_qty < r.quantity THEN
    RAISE EXCEPTION 'Insufficient stock in "%" (available: %)', v_src_room_name, COALESCE(v_level_qty, 0);
  END IF;

  INSERT INTO public.stock_transfers (
    id, from_shop_id, to_shop_id, from_room_id, to_room_id, user_id, reason, transfer_date,
    from_shop_name, to_shop_name, from_room_name, to_room_name
  ) VALUES (
    r.id, r.from_shop_id, r.to_shop_id, v_src_room, p_dest_room_id, r.requested_by, r.reason, v_now,
    r.from_shop_name, r.to_shop_name, v_src_room_name, v_dst_room_name
  );

  PERFORM set_config('app.skip_level_sync', 'on', true);

  SELECT id INTO v_dest_product FROM public.products
   WHERE shop_id = r.to_shop_id AND sku = v_sku FOR UPDATE;

  IF v_dest_product IS NULL THEN
    INSERT INTO public.products (shop_id, room_id, name, sku, category, quantity, min_stock, price, size)
    VALUES (r.to_shop_id, p_dest_room_id, v_name, v_sku, v_category, 0, v_min_stock, v_price, v_size)
    RETURNING id INTO v_dest_product;
  ELSIF (r.variant_id IS NOT NULL) <> EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = v_dest_product) THEN
    RAISE EXCEPTION 'Product "%" exists in the destination shop with a different size/variant setup', v_name;
  END IF;

  IF r.variant_id IS NOT NULL THEN
    UPDATE public.product_variants SET quantity = quantity - r.quantity WHERE id = r.variant_id;

    SELECT id, quantity INTO v_dest_variant, v_dest_qty FROM public.product_variants
     WHERE product_id = v_dest_product AND size = v_var_size FOR UPDATE;
    IF v_dest_variant IS NULL THEN
      INSERT INTO public.product_variants (product_id, size, sku, price, quantity, min_stock)
      VALUES (v_dest_product, v_var_size, v_var_sku, v_var_price, 0, v_var_min)
      RETURNING id INTO v_dest_variant;
      v_dest_qty := 0;
    END IF;
    UPDATE public.product_variants SET quantity = quantity + r.quantity WHERE id = v_dest_variant;
  ELSE
    UPDATE public.products SET quantity = quantity - r.quantity, updated_at = now() WHERE id = r.source_product_id;

    SELECT quantity INTO v_dest_qty FROM public.products WHERE id = v_dest_product;
    UPDATE public.products SET quantity = quantity + r.quantity, updated_at = now() WHERE id = v_dest_product;
  END IF;

  PERFORM public.adjust_inventory_level(r.from_shop_id, v_src_room,     r.source_product_id, r.variant_id,  -r.quantity);
  PERFORM public.adjust_inventory_level(r.to_shop_id,   p_dest_room_id, v_dest_product,      v_dest_variant,  r.quantity);

  INSERT INTO public.inventory_movements (
    shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after, from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at, reason,
    metadata, idempotency_key
  ) VALUES (
    r.from_shop_id, r.source_product_id, r.variant_id, 'TRANSFER_OUT', -r.quantity,
    v_level_qty, v_level_qty - r.quantity,
    v_src_room, p_dest_room_id,
    r.id, 'transfer', r.requested_by, v_now, r.reason,
    jsonb_build_object(
      'transfer_id', r.id, 'request_id', r.id, 'approved_by', v_user,
      'from_shop_name', r.from_shop_name, 'dest_shop_name', r.to_shop_name,
      'from_room_name', v_src_room_name, 'to_room_name', v_dst_room_name
    ),
    'transfer_out:' || r.id::text
  ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  INSERT INTO public.inventory_movements (
    shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after, from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at, reason,
    metadata, idempotency_key
  ) VALUES (
    r.to_shop_id, v_dest_product, v_dest_variant, 'TRANSFER_IN', r.quantity,
    COALESCE(v_dest_qty, 0), COALESCE(v_dest_qty, 0) + r.quantity,
    v_src_room, p_dest_room_id,
    r.id, 'transfer', v_user, v_now, r.reason,
    jsonb_build_object(
      'transfer_id', r.id, 'request_id', r.id, 'requested_by', r.requested_by,
      'from_shop_name', r.from_shop_name, 'dest_shop_name', r.to_shop_name,
      'from_room_name', v_src_room_name, 'to_room_name', v_dst_room_name
    ),
    'transfer_in:' || r.id::text
  ) ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  INSERT INTO public.stock_transfer_items (
    transfer_id, product_id, variant_id, dest_product_id, dest_variant_id,
    quantity, product_name, variant_size, sku
  ) VALUES (
    r.id, r.source_product_id, r.variant_id, v_dest_product, v_dest_variant,
    r.quantity, v_name, v_var_size, COALESCE(v_var_sku, v_sku)
  );

  UPDATE public.shop_transfer_requests
     SET status = 'approved', decided_by = v_user, decided_at = v_now,
         dest_room_id = p_dest_room_id, dest_room_name = v_dst_room_name
   WHERE id = r.id;

  INSERT INTO public.shop_notifications (shop_id, title, message)
  VALUES
    (r.to_shop_id, 'Incoming Transfer',
     'Received ' || r.quantity || ' units of ' || r.product_name
       || ' from ' || r.from_shop_name || ' into ' || v_dst_room_name
       || '. New stock: ' || (COALESCE(v_dest_qty, 0) + r.quantity)),
    (r.from_shop_id, 'Transfer approved',
     r.to_shop_name || ' approved your transfer of ' || r.quantity || ' units of ' || r.product_name || '.');

  PERFORM set_config('app.skip_level_sync', 'off', true);
  RETURN v_dest_product;
END;
$function$;

REVOKE ALL ON FUNCTION public.approve_shop_transfer(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_shop_transfer(uuid, uuid) TO authenticated, service_role;

-- ─── 6. Reject / cancel ──────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.reject_shop_transfer(
  p_request_id uuid,
  p_note       text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user uuid := auth.uid();
  r      public.shop_transfer_requests%ROWTYPE;
  v_note text := NULLIF(btrim(p_note), '');
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'Note is too long (max 500 characters)';
  END IF;

  SELECT * INTO r FROM public.shop_transfer_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND OR NOT public.has_shop_permission(r.to_shop_id, 'approve_transfers') THEN
    RAISE EXCEPTION 'Transfer request not found' USING ERRCODE = '42501';
  END IF;
  IF r.status <> 'pending' THEN
    RAISE EXCEPTION 'This transfer was already %', r.status USING ERRCODE = '22023';
  END IF;

  UPDATE public.shop_transfer_requests
     SET status = 'rejected', decided_by = v_user, decided_at = now(), decision_note = v_note
   WHERE id = r.id;

  INSERT INTO public.shop_notifications (shop_id, title, message)
  VALUES (r.from_shop_id, 'Transfer rejected',
          r.to_shop_name || ' rejected your transfer of ' || r.quantity || ' units of ' || r.product_name
            || COALESCE('. Reason: ' || v_note, '.'));
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_shop_transfer(p_request_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user uuid := auth.uid();
  r      public.shop_transfer_requests%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO r FROM public.shop_transfer_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND OR NOT (
    r.requested_by = v_user
    OR EXISTS (SELECT 1 FROM public.shop_members m
                WHERE m.shop_id = r.from_shop_id AND m.user_id = v_user AND m.role = 'owner')
  ) THEN
    RAISE EXCEPTION 'Transfer request not found' USING ERRCODE = '42501';
  END IF;
  IF r.status <> 'pending' THEN
    RAISE EXCEPTION 'This transfer was already %', r.status USING ERRCODE = '22023';
  END IF;

  UPDATE public.shop_transfer_requests
     SET status = 'cancelled', decided_by = v_user, decided_at = now()
   WHERE id = r.id;
END;
$function$;

REVOKE ALL ON FUNCTION public.reject_shop_transfer(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_shop_transfer(uuid)       FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_shop_transfer(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_shop_transfer(uuid)       TO authenticated, service_role;

COMMIT;
