-- =============================================================================
-- 20261208105000_enforce_plan_limits.sql
--
-- Every plan has a real cap: nothing is unlimited any more.
--
-- Before: the product and sales triggers skipped every pro / ultra_pro /
-- free_forever shop, the Free caps were hard-coded (50 / 100), room and
-- category limits only applied to 'free', staff limit was a hard-coded 3, and
-- shop-count read the raw plan row (an expired Pro still got Pro's allowance).
--
-- Now every limit is read from subscription_plans through the entitlement
-- resolver, so an expired or lapsed plan falls back to the Free limits and the
-- superadmin plan editor is the single source of truth.
--
-- Existing data is never deleted or rejected: shops already over a new limit
-- keep what they have; only NEW rows are blocked. No CHECK constraints are added.
--
-- Sales cap: a fresh sale is blocked at the cap. A sale whose created_at is more
-- than 5 minutes old is an offline replay (or a backdated entry): it is still
-- accepted, up to a small hard ceiling (cap + max(10, 10%)), so a sale already
-- made at the counter is not lost, while backdating cannot bypass the cap.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- --- 1. Plan limits ----------------------------------------------------------
UPDATE public.subscription_plans SET
  max_shops = 2, max_products_per_shop = 300, max_staff_per_shop = 5,
  max_sales_per_month = 1500, max_rooms_per_shop = 10, max_categories_per_owner = 25
WHERE name = 'pro';

UPDATE public.subscription_plans SET
  max_shops = 10, max_products_per_shop = 2000, max_staff_per_shop = 20,
  max_sales_per_month = 10000, max_rooms_per_shop = 30, max_categories_per_owner = 60
WHERE name IN ('ultra_pro', 'free_forever');

-- Free (legacy 'trial' row and canonical 'free' row): unchanged numbers, set
-- explicitly so both rows agree.
UPDATE public.subscription_plans SET
  max_shops = 1, max_products_per_shop = 50, max_staff_per_shop = 2,
  max_sales_per_month = 100, max_rooms_per_shop = 5, max_categories_per_owner = 10
WHERE name IN ('trial', 'free');

-- --- 2. Limit helpers (not callable by clients) ------------------------------
CREATE OR REPLACE FUNCTION public._user_limits(p_user_id uuid)
RETURNS TABLE (
  max_shops integer, max_products integer, max_staff integer,
  max_sales integer, max_rooms integer, max_cats integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT e.max_shops, e.max_products_per_shop, e.max_staff_per_shop,
         e.max_sales_per_month, e.max_rooms_per_shop, e.max_categories_per_owner
    FROM public._resolve_user_entitlement_internal(p_user_id) e
$$;

CREATE OR REPLACE FUNCTION public._shop_limits(p_shop_id uuid)
RETURNS TABLE (
  max_shops integer, max_products integer, max_staff integer,
  max_sales integer, max_rooms integer, max_cats integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.*
    FROM public._user_limits(
      COALESCE(
        (SELECT s.billing_owner_id FROM public.shops s WHERE s.id = p_shop_id),
        (SELECT sm.user_id FROM public.shop_members sm
          WHERE sm.shop_id = p_shop_id AND sm.role = 'owner'
          ORDER BY sm.created_at ASC, sm.id ASC LIMIT 1)
      )
    ) l
$$;

REVOKE ALL ON FUNCTION public._user_limits(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._shop_limits(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._user_limits(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._shop_limits(uuid) TO service_role;

-- --- 3. Trigger functions ----------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_product_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_count int; v_max int;
BEGIN
  SELECT l.max_products INTO v_max FROM public._shop_limits(NEW.shop_id) l;
  v_max := COALESCE(v_max, 50);
  SELECT COUNT(*) INTO v_count FROM public.products
   WHERE shop_id = NEW.shop_id AND is_archived = false;
  IF v_count >= v_max THEN
    RAISE EXCEPTION 'product_limit_reached: your plan allows % products per shop', v_max;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_sales_monthly_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_count int; v_max int; v_start timestamptz; v_replay boolean;
BEGIN
  SELECT l.max_sales INTO v_max FROM public._shop_limits(NEW.shop_id) l;
  v_max := COALESCE(v_max, 100);

  -- Count inside the Nairobi calendar month the sale belongs to.
  v_start := public.nairobi_month_start(COALESCE(NEW.created_at, now()));
  SELECT COUNT(*) INTO v_count FROM public.sales
   WHERE shop_id = NEW.shop_id
     AND created_at >= v_start
     AND created_at <  v_start + interval '1 month';

  IF v_count >= v_max THEN
    v_replay := NEW.created_at IS NOT NULL
                AND NEW.created_at < now() - interval '5 minutes';
    IF NOT v_replay OR v_count >= v_max + GREATEST(10, ceil(v_max * 0.1)::int) THEN
      RAISE EXCEPTION 'sales_monthly_limit_reached: your plan allows % sales per month', v_max;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_room_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_count int; v_max int;
BEGIN
  SELECT l.max_rooms INTO v_max FROM public._shop_limits(NEW.shop_id) l;
  v_max := COALESCE(v_max, 5);
  SELECT COUNT(*) INTO v_count FROM public.rooms WHERE shop_id = NEW.shop_id;
  IF v_count >= v_max THEN
    RAISE EXCEPTION 'room limit reached: your plan allows % rooms per shop', v_max;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_category_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_count int; v_max int;
BEGIN
  SELECT l.max_cats INTO v_max FROM public._user_limits(NEW.owner_id) l;
  v_max := COALESCE(v_max, 10);
  SELECT COUNT(*) INTO v_count FROM public.categories WHERE owner_id = NEW.owner_id;
  IF v_count >= v_max THEN
    RAISE EXCEPTION 'category limit reached: your plan allows % categories', v_max;
  END IF;
  RETURN NEW;
END;
$$;

-- --- 4. RPCs: shop count and staff invites read the effective limit ---------

CREATE OR REPLACE FUNCTION public.create_additional_shop(p_name text, p_address text DEFAULT NULL::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id   uuid;
  v_max_shops integer;
  v_owned     integer;
  v_shop      public.shops%ROWTYPE;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  p_name := trim(p_name);
  IF p_name = '' THEN
    RAISE EXCEPTION 'Shop name cannot be empty' USING ERRCODE = '22023';
  END IF;

  -- Effective limit: an expired or lapsed plan falls back to Free limits.
  SELECT l.max_shops INTO v_max_shops FROM public._user_limits(v_user_id) l;

  v_max_shops := COALESCE(v_max_shops, 1);

  SELECT COUNT(*) INTO v_owned
  FROM public.shop_members
  WHERE user_id = v_user_id AND role = 'owner';

  IF v_owned >= v_max_shops THEN
    RAISE EXCEPTION 'shop_limit_reached' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.shops (name, address)
  VALUES (p_name, NULLIF(trim(COALESCE(p_address, '')), ''))
  RETURNING * INTO v_shop;

  INSERT INTO public.shop_members (shop_id, user_id, role)
  VALUES (v_shop.id, v_user_id, 'owner');

  -- Default room so the shop is immediately usable
  INSERT INTO public.rooms (shop_id, name)
  VALUES (v_shop.id, 'Main Store');

  RETURN to_json(v_shop);
END;
$function$;

CREATE OR REPLACE FUNCTION public.setup_owner_shop(p_user_id uuid, p_shop_name text, p_shop_address text, p_full_name text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  -- Effective limit: an expired or lapsed plan falls back to Free limits.
  SELECT l.max_shops INTO v_max_shops FROM public._user_limits(auth.uid()) l;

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
$function$;

CREATE OR REPLACE FUNCTION public.create_shop_invite(p_shop_id uuid, p_email text, p_role user_role)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_invite_id uuid;
  v_max_staff integer;
  v_count     integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = p_shop_id AND user_id = auth.uid() AND role = 'owner'
  ) THEN
    RAISE EXCEPTION 'Only shop owners can invite staff' USING ERRCODE = '42501';
  END IF;

  SELECT l.max_staff INTO v_max_staff FROM public._shop_limits(p_shop_id) l;
  v_max_staff := COALESCE(v_max_staff, 2);
  SELECT COUNT(*) INTO v_count FROM public.shop_members WHERE shop_id = p_shop_id AND role = 'staff';

  IF v_count >= v_max_staff THEN
    RAISE EXCEPTION 'Staff limit reached: your plan allows % staff per shop', v_max_staff USING ERRCODE = 'P0001';
  END IF;

  -- Expire any prior pending invite for this email/shop
  UPDATE public.shop_invites
  SET status = 'expired'
  WHERE shop_id = p_shop_id
    AND email = lower(trim(p_email))
    AND status = 'pending';

  INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, expires_at)
  VALUES (p_shop_id, auth.uid(), lower(trim(p_email)), p_role, now() + INTERVAL '7 days')
  RETURNING id INTO v_invite_id;

  RETURN v_invite_id;
END;
$function$;

COMMIT;
