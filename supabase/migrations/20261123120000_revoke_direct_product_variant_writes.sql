-- 20261123120000_revoke_direct_product_variant_writes.sql
--
-- Authenticated users (including staff) could write public.product_variants
-- straight through the REST API:
--   * 019_revoke_direct_writes.sql revoked INSERT/UPDATE/DELETE from
--     authenticated on sales, sale_items, stock_movements and products, but
--     never on product_variants (no REVOKE for it exists in any migration);
--   * the pv_insert / pv_update / pv_delete policies (041) only check shop
--     membership, not role;
--   * trg_variants_to_levels (SECURITY DEFINER) copies a quantity edit into
--     inventory_levels, so a direct edit changes room stock too, with no
--     stock_movements / inventory_movements row.
-- A staff member could therefore invent or erase variant stock, or delete a
-- variant (sale_items.variant_id is ON DELETE SET NULL, which later makes
-- void_sale restore stock onto the product instead of the variant), bypassing
-- every RPC and the ledger.
--
-- The app's three variant writes therefore go through RPCs, and no client code
-- writes the table directly any more: create_product_variants (20261113170000,
-- made SECURITY DEFINER below), update_product_variant and
-- delete_product_variant (20261123115000). Applying THIS file before those
-- RPCs exist, or before an app version that calls them is deployed, would
-- break variant editing and deletion, so it refuses to run without them.
--
-- Change:
--   1. create_product_variants was SECURITY INVOKER ON PURPOSE (20261113170000):
--      its INSERT ran as the caller and relied on the INSERT privilege and the
--      pv_insert policy. Revoking INSERT would break it (and with it the
--      CREATE_VARIANTS sync command), so it becomes SECURITY DEFINER with the
--      same check done explicitly: every product named must belong to a shop
--      the caller is a member of (what pv_insert enforced). Everything else is
--      unchanged: same signature, return value, replay / "Sync conflict"
--      semantics and search_path. Its EXECUTE list is restated below
--      (authenticated only), as in 20261113170000.
--   2. REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
--      public.product_variants FROM authenticated, anon. TRUNCATE ignores RLS
--      and TRIGGER would let a caller attach a trigger to the table, so the
--      RLS policies alone were not enough; the app needs none of the six (a
--      product's variants still go with it through the foreign key's ON DELETE
--      CASCADE, which runs as the table owner).
--        * authenticated: loses all six, keeps SELECT.
--        * anon: loses all six, keeps only SELECT, which the RLS policies
--          reduce to zero rows because auth.uid() is NULL.
--        * service_role: its privileges on the TABLE are not touched by this
--          REVOKE. It keeps every table privilege (and BYPASSRLS), so
--          migrations and admin tooling are unaffected. The function's EXECUTE
--          list is a separate matter: this migration revokes EXECUTE on
--          create_product_variants from PUBLIC, anon and service_role and
--          grants it to authenticated only (restating 20261113170000, so a
--          no-op where that migration is already applied).
--      The RLS policies stay as defence in depth. Every other writer of the
--      table is already SECURITY DEFINER (record_sale, void_sale,
--      transfer_stock, process_customer_return, record_inventory_movement).
--
-- SECURITY DEFINER requirements (create_product_variants):
--   * It runs with its OWNER's privileges, not the caller's. The owner needs
--     INSERT on public.product_variants and read access (SELECT) to
--     public.products and public.shop_members.
--   * ASSUMPTION, NOT A VERIFIED PRODUCTION FACT: this migration assumes the
--     Supabase `postgres` role owns the function and the relevant tables and
--     has BYPASSRLS (so the owner's INSERT is not stopped by the pv_insert
--     policy). This must be confirmed with read-only queries on production
--     before deploying: the function's owner, the tables' owners,
--     pg_roles.rolbypassrls for that role, and the current table ACLs.
--   * Because the owner bypasses RLS, the pv_insert policy no longer protects
--     this INSERT, so the function performs its own explicit shop-membership
--     check: every product named must belong to a shop the caller is a member
--     of (matched on auth.uid(), never on a payload field). Without it any
--     signed-in user could add variants to any shop's products.
--   * SET search_path = public, pg_temp is safe here: every relation is
--     schema-qualified (public.*, auth.uid()); pg_catalog is searched first
--     implicitly (it is not listed), so nothing in public can shadow a
--     built-in function or operator; and pg_temp is last, so a temporary
--     object cannot shadow anything.
--
-- create_product_variants and price (new in this version of the function):
--   * Prices are an owner decision (see update_product_variant). A STAFF member
--     may still create sizes, but only at the product's own price: a row whose
--     price differs from products.price is refused with 42501 "Only owners can
--     set a variant price different from the product price" and the whole batch
--     is refused. A staff row without a price takes the product's price (it
--     used to take 0, which the POS would sell at). Owners keep the previous
--     behaviour exactly (any price; omitted = 0). The rule applies to rows that
--     would be INSERTED: a replay of an id that already exists is not
--     re-checked, so an applied offline batch is still an idempotent no-op.
--   * Platform admins (profiles.is_admin) are treated as owners of every shop, as
--     in manage_product and update_product_variant.
--
-- Safe to run twice. Refuses to run (changing nothing) unless the 20261113170000
-- create_product_variants and the 20261123115000 update_product_variant /
-- delete_product_variant are present. The database check cannot see the app:
-- deploy the app version that uses the RPCs BEFORE applying this file, or older
-- clients that still write variants directly will fail.

BEGIN;

-- Give up instead of queueing behind a long transaction (as 20261120000000).
SET LOCAL lock_timeout = '5s';

DO $pre$
DECLARE
  v_count integer;
  v_src   text;
BEGIN
  IF to_regclass('public.product_variants') IS NULL THEN
    RAISE EXCEPTION 'product_variants revoke aborted: public.product_variants does not exist (nothing changed)';
  END IF;

  SELECT count(*) INTO v_count
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'create_product_variants';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'product_variants revoke aborted: expected exactly one public.create_product_variants, found % (apply 20261113170000 first; nothing changed)', v_count;
  END IF;

  -- create_product_variants below treats platform admins as owners of every shop.
  -- That is only safe once nobody can promote themselves (see 20261112120000).
  IF to_regclass('public.profiles') IS NULL
     OR has_column_privilege('anon', 'public.profiles', 'is_admin', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'UPDATE') THEN
    RAISE EXCEPTION 'product_variants revoke aborted: profiles.is_admin is missing or still updatable by anon / authenticated (apply 20261112120000_lockdown_profiles_is_admin.sql first; nothing changed)';
  END IF;

  IF to_regprocedure('public.update_product_variant(uuid,jsonb)') IS NULL
     OR to_regprocedure('public.delete_product_variant(uuid)') IS NULL THEN
    RAISE EXCEPTION 'product_variants revoke aborted: update_product_variant / delete_product_variant are missing (apply 20261123115000 first; nothing changed)';
  END IF;

  SELECT p.prosrc INTO v_src
    FROM pg_proc p WHERE p.oid = to_regprocedure('public.create_product_variants(jsonb)');
  IF v_src IS NULL
     OR position('Sync conflict: a variant id is already used by another product or shop' IN v_src) = 0 THEN
    RAISE EXCEPTION 'product_variants revoke aborted: public.create_product_variants(jsonb) is not the 20261113170000 definition (nothing changed)';
  END IF;
END
$pre$;

-- ─── create_product_variants: SECURITY DEFINER with an explicit check ───────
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

REVOKE ALL ON FUNCTION public.create_product_variants(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_product_variants(jsonb) TO authenticated;

-- ─── No direct writes ────────────────────────────────────────────────────────
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.product_variants FROM authenticated, anon;

COMMIT;
