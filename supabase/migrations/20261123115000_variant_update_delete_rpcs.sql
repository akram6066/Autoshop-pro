-- 20261123115000_variant_update_delete_rpcs.sql
--
-- Server-side replacements for the two direct client writes on
-- public.product_variants that the app still made (src/hooks/useVariants.ts:
-- UPDATE from useUpdateVariant, DELETE from useDeleteVariant). Applied BEFORE
-- 20261123120000_revoke_direct_product_variant_writes.sql, which removes the
-- table privileges these calls relied on. (Variant creation already has its
-- RPC: create_product_variants, 20261113170000.)
--
-- update_product_variant(p_variant_id uuid, p_changes jsonb) RETURNS jsonb
--   * Changes ONLY size, sku, price and min_stock. Any other key (quantity,
--     product_id, id, shop_id, user_id, ...) is refused with 22023 and nothing
--     is written. Stock is NOT changed here: a quantity change goes through
--     record_inventory_movement, which writes the ledger rows and keeps
--     inventory_levels in step (the client sends a relative ADJUSTMENT movement).
--   * Caller must be a member (owner or staff) of the variant's shop. The shop is
--     derived from variant -> product, never taken from the payload. A missing
--     variant and another shop's variant raise the same 42501 error.
--   * Roles: owner AND staff may change size, sku and min_stock. Only an OWNER may
--     change the PRICE: a price that differs from the current one is refused with
--     42501 "Only owners can change prices" and NOTHING in the call is applied
--     (a staff call that also renames the size changes nothing). Re-sending the
--     current price is not a change and is accepted, so a client that always
--     sends the whole form still works for staff.
--   * Platform admins (profiles.is_admin) are treated as owners of EVERY shop, as
--     in manage_product (where v_caller_is_admin bypasses the membership and the
--     owner checks): they may update, re-price and delete any variant, member of
--     the shop or not. This is the established behaviour and is kept.
--   * Values are validated server side (size 1..100 chars, sku <= 100 chars or
--     null, price 0..9999999999.99, min_stock integer >= 0). A duplicate size
--     under the same product is refused with a readable 23505.
--   * Idempotent: setting the same values again changes nothing.
--
-- delete_product_variant(p_variant_id uuid) RETURNS boolean
--   * Owner only (as for a product's hard delete), or a platform admin. A variant
--     that does not exist or belongs to a shop the caller is not a member of
--     (and the caller is no admin) returns false and changes nothing (an
--     idempotent replay, and no cross-shop signal).
--   * Refused (55000) while the variant still holds stock (variant total or any
--     inventory_levels row): adjust it to 0 through the ledger first. Nothing is
--     ever written off silently, and the inventory_levels cascade can therefore
--     never remove real stock.
--   * Refused (55000) while any sale item, customer return, stock transfer item
--     or legacy transfer item references it: those rows would lose their size
--     (ON DELETE SET NULL), and a later void_sale would then restore stock onto
--     the product instead of the size. Ledger rows (inventory_movements,
--     stock_movements) do not block: they are immutable history and keep their
--     other columns; the audit trigger records the deleted size and sku.
--
-- SECURITY DEFINER requirements (both functions):
--   * They run with their OWNER's privileges, not the caller's. The owner needs
--     UPDATE / DELETE on public.product_variants and read access to
--     public.products, public.shop_members, public.inventory_levels and the
--     referencing tables.
--   * ASSUMPTION, NOT A VERIFIED PRODUCTION FACT: the Supabase `postgres` role
--     owns the functions and tables and has BYPASSRLS. Confirm with read-only
--     queries on production before deploying (function / table owners,
--     pg_roles.rolbypassrls, current ACLs).
--   * Because the owner bypasses RLS, each function performs its own explicit
--     membership (and, for delete, owner) check on auth.uid().
--   * SET search_path = public, pg_temp is safe: every relation is
--     schema-qualified, pg_catalog is searched first implicitly, pg_temp last.
--   * EXECUTE is revoked from PUBLIC, anon and service_role and granted to
--     authenticated only.
--
-- Dependencies: product_variants (037), products, shop_members, inventory_levels
-- (20261003120000), sale_items, customer_returns (20261107140000),
-- stock_transfer_items (20261003120000 / 20261004130000), transfer_items
-- (20260716095954), profiles.is_admin (044), and the ledger immutability trigger as
-- amended by 20261028181500 (it must allow the FK unlink of a deleted size's ledger
-- rows). The migration refuses to run, changing nothing, if one is missing.
--
-- It ALSO refuses to run while authenticated or anon can still UPDATE
-- profiles.is_admin. Treating admins as owners of every shop is only safe when
-- nobody can promote themselves: until 20261112120000_lockdown_profiles_is_admin.sql
-- is applied, any signed-in user could set their own is_admin = true, and with
-- this migration that would mean editing prices and deleting sizes in ANY shop.
-- (manage_product already has that exposure today; this migration must not widen it.)
--
-- Safe to run twice (CREATE OR REPLACE). Recovery: forward-fix only.

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $pre$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(t, ', ') INTO v_missing
    FROM unnest(ARRAY[
      'product_variants', 'products', 'shop_members', 'inventory_levels',
      'sale_items', 'customer_returns', 'stock_transfer_items', 'transfer_items'
    ]) AS t
   WHERE to_regclass('public.' || t) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'variant RPCs aborted: missing table(s): % (apply the earlier migrations first; nothing changed)', v_missing;
  END IF;

  IF to_regclass('public.profiles') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_attribute
        WHERE attrelid = 'public.profiles'::regclass AND attname = 'is_admin' AND NOT attisdropped
     ) THEN
    RAISE EXCEPTION 'variant RPCs aborted: public.profiles.is_admin is missing (apply 044_admin.sql first; nothing changed)';
  END IF;

  -- Deleting a size makes PostgreSQL unlink its ledger rows (inventory_movements.variant_id
  -- is ON DELETE SET NULL). The ORIGINAL immutability trigger (20261008130000) refuses that
  -- UPDATE; only the version amended by 20261028181500 allows an unlink that changes no
  -- quantity. Without it every delete of a size that ever had stock would fail.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'prevent_inventory_movement_mutation'
       AND position('allow_movement_mutation' IN p.prosrc) = 0
  ) THEN
    RAISE EXCEPTION 'variant RPCs aborted: the inventory_movements immutability trigger is the pre-20261028181500 version, which would refuse to unlink ledger rows when a size is deleted (apply 20261028181500 first; nothing changed)';
  END IF;

  -- Effective privilege (table-level, column-level, PUBLIC and inherited grants all count).
  IF has_column_privilege('anon', 'public.profiles', 'is_admin', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'UPDATE') THEN
    RAISE EXCEPTION 'variant RPCs aborted: anon or authenticated can still UPDATE profiles.is_admin, so any user could promote themselves to platform admin (apply 20261112120000_lockdown_profiles_is_admin.sql first; nothing changed)';
  END IF;
END
$pre$;

-- ─── update_product_variant ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_product_variant(
  p_variant_id uuid,
  p_changes    jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid       uuid := auth.uid();
  v_key       text;
  v_has_size  boolean;
  v_has_sku   boolean;
  v_has_price boolean;
  v_has_min   boolean;
  v_size      text;
  v_sku       text;
  v_price     numeric;
  v_min       integer;
  v_num       numeric;
  v_shop_id   uuid;
  v_cur_price numeric;
  v_is_admin  boolean;
  v_row       public.product_variants;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_variant_id IS NULL THEN
    RAISE EXCEPTION 'Invalid request: a variant id is required' USING ERRCODE = '22023';
  END IF;

  -- Read from profiles for the CALLER only, never from the payload.
  v_is_admin := COALESCE((SELECT pr.is_admin FROM public.profiles pr WHERE pr.id = v_uid), false);

  IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid request: changes must be a JSON object' USING ERRCODE = '22023';
  END IF;

  FOR v_key IN SELECT jsonb_object_keys(p_changes) LOOP
    IF v_key NOT IN ('size', 'sku', 'price', 'min_stock') THEN
      RAISE EXCEPTION 'Invalid change: "%" cannot be changed here', left(v_key, 40) USING ERRCODE = '22023';
    END IF;
  END LOOP;

  v_has_size  := p_changes ? 'size';
  v_has_sku   := p_changes ? 'sku';
  v_has_price := p_changes ? 'price';
  v_has_min   := p_changes ? 'min_stock';

  IF NOT (v_has_size OR v_has_sku OR v_has_price OR v_has_min) THEN
    RAISE EXCEPTION 'Invalid request: no changes supplied' USING ERRCODE = '22023';
  END IF;

  IF v_has_size THEN
    IF jsonb_typeof(p_changes -> 'size') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Invalid size: it must be text' USING ERRCODE = '22023';
    END IF;
    v_size := btrim(p_changes ->> 'size');
    IF v_size = '' OR char_length(v_size) > 100 THEN
      RAISE EXCEPTION 'Invalid size: it must be 1 to 100 characters' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_has_sku THEN
    IF jsonb_typeof(p_changes -> 'sku') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Invalid SKU: it must be text or empty' USING ERRCODE = '22023';
    END IF;
    v_sku := NULLIF(btrim(p_changes ->> 'sku'), '');
    IF v_sku IS NOT NULL AND char_length(v_sku) > 100 THEN
      RAISE EXCEPTION 'Invalid SKU: it can be at most 100 characters' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_has_price THEN
    IF jsonb_typeof(p_changes -> 'price') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Invalid price: it must be a number' USING ERRCODE = '22023';
    END IF;
    v_num := (p_changes ->> 'price')::numeric;
    IF v_num < 0 OR v_num >= 10000000000 THEN
      RAISE EXCEPTION 'Invalid price: it must be between 0 and 9999999999.99' USING ERRCODE = '22023';
    END IF;
    v_price := round(v_num, 2);
  END IF;

  IF v_has_min THEN
    IF jsonb_typeof(p_changes -> 'min_stock') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Invalid minimum stock: it must be a number' USING ERRCODE = '22023';
    END IF;
    v_num := (p_changes ->> 'min_stock')::numeric;
    IF v_num <> trunc(v_num) OR v_num < 0 OR v_num > 2147483647 THEN
      RAISE EXCEPTION 'Invalid minimum stock: it must be a whole number, 0 or more' USING ERRCODE = '22023';
    END IF;
    v_min := v_num::integer;
  END IF;

  -- Authorization and lock in one statement: the variant must exist AND belong
  -- to a product of a shop the caller is a member of. Missing and foreign
  -- variants are indistinguishable. The message matches the sync route's list
  -- of safe authorization messages, so the client shows it as is.
  SELECT p.shop_id, v.price
    INTO v_shop_id, v_cur_price
    FROM public.product_variants v
    JOIN public.products p ON p.id = v.product_id
   WHERE v.id = p_variant_id
     AND (
       v_is_admin
       OR EXISTS (
         SELECT 1 FROM public.shop_members sm
          WHERE sm.shop_id = p.shop_id AND sm.user_id = v_uid
       )
     )
     FOR UPDATE OF v;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Variant does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Prices are an owner decision. Checked after membership (so it reveals
  -- nothing about other shops) and before the UPDATE (so a refused call changes
  -- nothing, including the other fields in it).
  IF v_has_price
     AND v_price IS DISTINCT FROM v_cur_price
     AND NOT v_is_admin
     AND NOT EXISTS (
       SELECT 1 FROM public.shop_members
        WHERE shop_id = v_shop_id AND user_id = v_uid AND role = 'owner'
     ) THEN
    RAISE EXCEPTION 'Only owners can change prices' USING ERRCODE = '42501';
  END IF;

  BEGIN
    UPDATE public.product_variants
       SET size      = CASE WHEN v_has_size  THEN v_size  ELSE size      END,
           sku       = CASE WHEN v_has_sku   THEN v_sku   ELSE sku       END,
           price     = CASE WHEN v_has_price THEN v_price ELSE price     END,
           min_stock = CASE WHEN v_has_min   THEN v_min   ELSE min_stock END
     WHERE id = p_variant_id
    RETURNING * INTO v_row;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Invalid size: another size of this product already uses that name' USING ERRCODE = '23505';
  END;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.update_product_variant(uuid, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.update_product_variant(uuid, jsonb) TO authenticated;

-- ─── delete_product_variant ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.delete_product_variant(
  p_variant_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid       uuid := auth.uid();
  v_shop_id   uuid;
  v_qty       integer;
  v_level_qty bigint;
  v_is_admin  boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_variant_id IS NULL THEN
    RAISE EXCEPTION 'Invalid request: a variant id is required' USING ERRCODE = '22023';
  END IF;

  -- Read from profiles for the CALLER only, never from the payload.
  v_is_admin := COALESCE((SELECT pr.is_admin FROM public.profiles pr WHERE pr.id = v_uid), false);

  -- Member of the variant's shop (or a platform admin), with the row locked.
  -- Anything else (no such variant, another shop's variant) is an idempotent
  -- no-op: false, no error.
  SELECT p.shop_id, v.quantity
    INTO v_shop_id, v_qty
    FROM public.product_variants v
    JOIN public.products p ON p.id = v.product_id
   WHERE v.id = p_variant_id
     AND (
       v_is_admin
       OR EXISTS (
         SELECT 1 FROM public.shop_members sm
          WHERE sm.shop_id = p.shop_id AND sm.user_id = v_uid
       )
     )
     FOR UPDATE OF v;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF NOT v_is_admin AND NOT EXISTS (
    SELECT 1 FROM public.shop_members
     WHERE shop_id = v_shop_id AND user_id = v_uid AND role = 'owner'
  ) THEN
    RAISE EXCEPTION 'Only owners can delete sizes' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(sum(quantity), 0) INTO v_level_qty
    FROM public.inventory_levels
   WHERE variant_id = p_variant_id;

  IF v_qty <> 0 OR v_level_qty <> 0 THEN
    RAISE EXCEPTION 'Invalid delete: this size still has stock (%). Adjust it to 0 first', GREATEST(v_qty, v_level_qty) USING ERRCODE = '55000';
  END IF;

  IF EXISTS (SELECT 1 FROM public.sale_items          WHERE variant_id = p_variant_id)
     OR EXISTS (SELECT 1 FROM public.customer_returns     WHERE variant_id = p_variant_id)
     OR EXISTS (SELECT 1 FROM public.stock_transfer_items WHERE variant_id = p_variant_id)
     OR EXISTS (SELECT 1 FROM public.transfer_items       WHERE variant_id = p_variant_id) THEN
    RAISE EXCEPTION 'Invalid delete: this size has sales, return or transfer history and cannot be deleted' USING ERRCODE = '55000';
  END IF;

  DELETE FROM public.product_variants WHERE id = p_variant_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_product_variant(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.delete_product_variant(uuid) TO authenticated;

COMMIT;
