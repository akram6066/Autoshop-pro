-- ─────────────────────────────────────────────────────────────────────────────
-- 20261130170000_require_room_for_new_size_stock.sql
--
-- create_product_variants: a size can no longer be created with stock when its
-- product has no (valid) room.
-- Prior definition: 20261123120000_revoke_direct_product_variant_writes.sql; every
-- rule of it is carried verbatim (authorization, owner-only price, replay and
-- conflict handling, all-or-nothing batch).
--
-- THE INVARIANT: for every size, product_variants.quantity = SUM of its
-- inventory_levels rows.
--
-- PROBLEM (measured on the real chain): create_product_variants with quantity 5 on
-- a product with NO room stored a size with total 5 and ZERO room rows, because
-- trg_variants_to_levels writes the level only IF the product has a room. No
-- screen calls it today (useCreateVariants has no caller), but queued
-- CREATE_VARIANTS entries and direct calls still reach it.
--
-- RULE: a size row that would be inserted with quantity > 0 needs a product room
-- that belongs to the product's shop: otherwise a permanent
-- 'Choose a location for this product: ...' (no room) or 'Location does not belong
-- to this shop'. A size with no stock is unaffected. A replayed id is not
-- re-validated. No room is invented.
--
-- NOT changed (reported): adding the FIRST size to a product that already holds
-- stock deletes the product's own level row but keeps its total (stock on a sized
-- product lives on its sizes; the product page already ignores the parent total).
--
-- Signature, SECURITY DEFINER, search_path = public, pg_temp and grants are
-- unchanged (restated below). Forward-only; atomic.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 0. Preconditions: fail closed, change nothing ────────────────────────────
DO $pre$
DECLARE
  v_src text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.create_product_variants(jsonb)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.create_product_variants(jsonb) does not exist; apply the earlier migrations first (nothing changed)';
  END IF;
  IF position('Sync conflict: a variant id is already used by another product or shop' IN v_src) = 0
     OR position('Only owners can set a variant price' IN v_src) = 0
     OR position('Not authorized for this product' IN v_src) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: public.create_product_variants is not the 20261123120000 definition; apply it first (nothing changed)';
  END IF;
  IF to_regclass('public.products') IS NULL OR to_regclass('public.rooms') IS NULL OR to_regclass('public.product_variants') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: products / rooms / product_variants are required (nothing changed)';
  END IF;
END
$pre$;

-- ─── 1. create_product_variants ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_product_variants(
  p_variants jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inserted integer;
  v_conflict uuid;
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_variants) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_variants must be a JSON array' USING ERRCODE = '22023';
  END IF;

  -- Read from profiles for the CALLER only, never from the payload.
  v_is_admin := COALESCE((SELECT pr.is_admin FROM public.profiles pr WHERE pr.id = v_uid), false);

  -- Replaces the pv_insert WITH CHECK the INVOKER version relied on: every
  -- variant must belong to a product of a shop the caller is a member of (a
  -- platform admin may use any product). One unauthorized row refuses the whole
  -- batch, before anything is written.
  IF NOT v_is_admin AND EXISTS (
    SELECT 1
      FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
     WHERE r.product_id IS NOT NULL  -- a missing product_id still fails on NOT NULL below, as before
       AND NOT EXISTS (
       SELECT 1
         FROM public.products p
         JOIN public.shop_members sm ON sm.shop_id = p.shop_id
        WHERE p.id = r.product_id
          AND sm.user_id = v_uid
     )
  ) THEN
    RAISE EXCEPTION 'Not authorized for this product' USING ERRCODE = '42501';
  END IF;

  -- Prices are an owner decision: a non-owner may create a size only at the
  -- product's own price. Only rows that would be inserted are checked (an id
  -- that already exists is a replay or a conflict, handled below).
  IF NOT v_is_admin AND EXISTS (
    SELECT 1
      FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
      JOIN public.products p ON p.id = r.product_id
     WHERE r.price IS NOT NULL
       AND r.price IS DISTINCT FROM p.price
       AND (r.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.product_variants v WHERE v.id = r.id))
       AND NOT EXISTS (
         SELECT 1 FROM public.shop_members sm
          WHERE sm.shop_id = p.shop_id AND sm.user_id = v_uid AND sm.role = 'owner'
       )
  ) THEN
    RAISE EXCEPTION 'Only owners can set a variant price different from the product price' USING ERRCODE = '42501';
  END IF;

  -- [room-required:begin] A SIZE'S STOCK NEEDS A LOCATION. A size has no room of
  -- its own: its starting stock goes to its PRODUCT's room (trg_variants_to_levels
  -- writes the level only IF the product has one). A size created with stock on a
  -- product without a room therefore had a total and NO room row. Only rows that
  -- would really be inserted are judged (an id that already exists is a replay or a
  -- conflict, handled below), and only AFTER the authorization and price rules, so
  -- an unauthorized caller learns nothing about the product.
  IF EXISTS (
    SELECT 1
      FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
      JOIN public.products p ON p.id = r.product_id
     WHERE COALESCE(r.quantity, 0) > 0
       AND p.room_id IS NULL
       AND (r.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.product_variants v WHERE v.id = r.id))
  ) THEN
    RAISE EXCEPTION 'Choose a location for this product: its sizes cannot hold stock until the product has a location';
  END IF;
  -- ...and that location must belong to the product's own shop (older rows may
  -- point into another shop; a level row would then be written there).
  IF EXISTS (
    SELECT 1
      FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
      JOIN public.products p ON p.id = r.product_id
     WHERE COALESCE(r.quantity, 0) > 0
       AND p.room_id IS NOT NULL
       AND (r.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.product_variants v WHERE v.id = r.id))
       AND NOT EXISTS (SELECT 1 FROM public.rooms rm WHERE rm.id = p.room_id AND rm.shop_id = p.shop_id)
  ) THEN
    RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
  END IF;
  -- [room-required:end]

  INSERT INTO public.product_variants (
    id, product_id, size, sku, price, quantity, min_stock, created_at
  )
  SELECT COALESCE(r.id, gen_random_uuid()), r.product_id, r.size, r.sku,
         COALESCE(
           r.price,
           CASE
             WHEN v_is_admin OR EXISTS (
               SELECT 1 FROM public.shop_members sm
                WHERE sm.shop_id = p.shop_id AND sm.user_id = v_uid AND sm.role = 'owner'
             ) THEN 0
             ELSE COALESCE(p.price, 0)
           END
         ),
         COALESCE(r.quantity, 0),
         COALESCE(r.min_stock, 0), COALESCE(r.created_at, now())
    FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
    LEFT JOIN public.products p ON p.id = r.product_id
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  -- Every id the caller named must now exist under the product it named
  -- (rows inserted just above count): an id owned by another product or
  -- another shop fails instead of being skipped.
  SELECT r.id INTO v_conflict
    FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
   WHERE r.id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.product_variants v
        WHERE v.id = r.id AND v.product_id = r.product_id
     )
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Sync conflict: a variant id is already used by another product or shop. No variants were saved.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  RETURN v_inserted;
END;
$$;

-- Grants exactly as 20261123120000 left them: authenticated only.
REVOKE ALL ON FUNCTION public.create_product_variants(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_product_variants(jsonb) TO authenticated;

COMMIT;
