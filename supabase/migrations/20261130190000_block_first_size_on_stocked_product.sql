-- ─────────────────────────────────────────────────────────────────────────────
-- 20261130190000_block_first_size_on_stocked_product.sql
--
-- create_product_variants: the FIRST size of a product that still holds stock of
-- its own is refused, and the parent products are locked before they are read.
-- Prior definition: 20261130170000_require_room_for_new_size_stock.sql; every rule
-- of it is carried verbatim (authorization, owner-only price, room rules, replay
-- and conflict handling, all-or-nothing batch).
--
-- THE INVARIANT: a product that has sizes keeps its stock on its sizes; a product
-- without sizes keeps it on itself.
--
-- PROBLEM (measured on the real chain): a product with total 5 and a level of 5
-- gets its first size. trg_variants_to_levels deletes the product-level location
-- rows (ANY quantity), products.quantity stays 5, and nothing can adjust it any
-- more (record_inventory_movement refuses product-level movements on a sized
-- product since 20261130180000).
--
-- RULE: when a batch would insert the first size of a product whose own stock is
-- above 0 (products.quantity or any product-level location row), the whole batch
-- is refused with a permanent 'Invalid sizes: ...'. The stock is not spread over
-- the sizes (the sizes' stock goes to the product's default room only, which
-- would collapse stock held in several rooms): it is adjusted to 0 first, then
-- the sizes are created with the quantities they really hold. A size with no
-- stock on a product with no stock is unaffected, a replayed id is not
-- re-validated, and a product that already has sizes is not judged again.
--
-- LOCKING: the parents of the rows that would be inserted are locked FOR UPDATE in
-- id order BEFORE their stock is read (lock order product -> variant -> level,
-- the order of every stock writer). Measured: a product-level movement already
-- waited behind a size insert (the size's foreign key takes a key-share lock on
-- the product), but the stock read here was unlocked, so a movement that
-- committed just before could still be missed. Ordered locking cannot deadlock
-- with another batch.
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
  IF position('[room-required:begin]' IN v_src) = 0
     OR position('Only owners can set a variant price' IN v_src) = 0
     OR position('Sync conflict: a variant id is already used by another product or shop' IN v_src) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: public.create_product_variants is not the 20261130170000 definition; apply it first (nothing changed)';
  END IF;
  IF to_regclass('public.products') IS NULL OR to_regclass('public.product_variants') IS NULL OR to_regclass('public.inventory_levels') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: products / product_variants / inventory_levels are required (nothing changed)';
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
  v_stock    integer;
  v_pids     uuid[];
  v_pid      uuid;
  v_ids      uuid[];
  v_existing uuid[];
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

  -- [first-size-lock:begin] LOCK THE PARENTS FIRST, in id order. Every stock writer
  -- (record_inventory_movement, transfer_stock, record_sale) takes the PRODUCT row
  -- before anything below it; so does this function now, before it reads the
  -- product's stock or room. Two batches that name the same products lock them in
  -- the same (id) order, so they queue instead of deadlocking, and a movement that
  -- committed a moment ago is visible to the checks that follow. Only products of
  -- rows that would really be inserted are locked, and only after the caller was
  -- authorized above (an unauthorized caller never takes a lock).
  -- The batch is read ONCE (jsonb_populate_recordset is the expensive part) into
  -- the ids of the products that would receive a NEW size; a pure replay leaves
  -- the array empty and takes no lock and runs no stock query.
  -- The "which of these ids exist already" question is asked through the primary key
  -- with an array (an index probe per id). Written as a correlated NOT EXISTS against
  -- the recordset it was planned as a hashed sub-plan that scanned ALL of
  -- product_variants (measured: 26,788 rows, 4 ms, growing with the table).
  v_ids := ARRAY(
    SELECT r.id
      FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
     WHERE r.id IS NOT NULL);
  v_existing := ARRAY(
    SELECT v.id FROM public.product_variants v WHERE v.id = ANY (v_ids));
  SELECT array_agg(DISTINCT r.product_id)
    INTO v_pids
    FROM jsonb_populate_recordset(NULL::public.product_variants, p_variants) r
   WHERE r.product_id IS NOT NULL
     AND (r.id IS NULL OR r.id <> ALL (v_existing));
  IF v_pids IS NOT NULL THEN
    PERFORM 1
       FROM public.products p
      WHERE p.id = ANY (v_pids)
      ORDER BY p.id
        FOR UPDATE;
  END IF;
  -- [first-size-lock:end]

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

  -- [first-size:begin] THE FIRST SIZE OF A PRODUCT THAT HOLDS ITS OWN STOCK.
  -- A product without sizes keeps its stock on itself (products.quantity and its
  -- product-level location rows). The moment its first size exists, that stock
  -- belongs to the sizes: trg_variants_to_levels deletes the product-level rows
  -- but leaves products.quantity, so the stock became a number nothing can
  -- adjust (record_inventory_movement refuses product-level movements on a
  -- sized product). The stock is never spread over the sizes silently: the first
  -- size is refused until the product's own stock has been adjusted to 0 (a stock
  -- adjustment, which leaves a ledger entry), and the sizes then get the
  -- quantities they really hold. Judged under the lock above, only for rows that
  -- would be inserted (a replay of an existing size is untouched), and only when
  -- the product has NO size yet.
  -- One product at a time with a SCALAR parameter (v_pids is already sorted and
  -- locked): a statement that takes the whole array as a parameter was re-planned
  -- on every call (several ms), this one gets a cached generic plan.
  IF v_pids IS NOT NULL THEN
    FOREACH v_pid IN ARRAY v_pids LOOP
      SELECT GREATEST(p.quantity, COALESCE((SELECT sum(l.quantity)
                                              FROM public.inventory_levels l
                                             WHERE l.product_id = p.id AND l.variant_id IS NULL), 0))
        INTO v_stock
        FROM public.products p
       WHERE p.id = v_pid
         AND NOT EXISTS (SELECT 1 FROM public.product_variants v WHERE v.product_id = p.id)
         AND (p.quantity > 0
              OR EXISTS (SELECT 1 FROM public.inventory_levels l
                          WHERE l.product_id = p.id AND l.variant_id IS NULL AND l.quantity > 0));
      IF v_stock IS NOT NULL THEN
        RAISE EXCEPTION 'Invalid sizes: this product still holds % unit(s) of its own stock. Adjust that stock to 0 before adding its first size, then give each size its own quantity.', v_stock;
      END IF;
    END LOOP;
  END IF;
  -- [first-size:end]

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

-- Grants exactly as 20261130170000 left them: authenticated only.
REVOKE ALL ON FUNCTION public.create_product_variants(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_product_variants(jsonb) TO authenticated;

COMMIT;
