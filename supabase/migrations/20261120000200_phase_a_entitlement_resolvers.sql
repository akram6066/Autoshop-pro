-- =============================================================================
-- 20261120000200_phase_a_entitlement_resolvers.sql
--
-- Phase A (Step 3 of 3): Centralized entitlement resolution engine, canonical
-- Africa/Nairobi monthly boundary helper, shop-plan initialization trigger, and
-- dual-read-compatible shop plan projection trigger.
--
-- Design guarantees:
--   * Real-time evaluation against now() — zero dependency on cron timeliness.
--   * Dual-read aware for rolling deploy: handles legacy is_admin_override=true
--     with status='free' AND new status='admin_override'; handles legacy 'trial'
--     zero-price plan AND canonical 'free' plan.
--   * Cancelled paid subscriptions retain their paid plan until current_period_end
--     (fixes F-03 immediately upon deployment).
--   * Newly created shops inherit the creator's effective plan immediately via
--     trg_shops_init_plan (fixes F-01 immediately upon deployment).
--   * Expired subscriptions strictly return 'free' plan limits & features even
--     if subscriptions.plan_id still references a paid plan (fixes F-04).
--   * Per-subscription custom_limits grandfathering overrides are honored ONLY
--     while paid-entitled (never inflating Free or expired caps).
-- =============================================================================

BEGIN;

-- ─── 1. Canonical Africa/Nairobi (EAT, UTC+3) calendar-month start ───────────

CREATE OR REPLACE FUNCTION public.nairobi_month_start(
  p_ts timestamptz DEFAULT now()
)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT (date_trunc('month', COALESCE(p_ts, now()) AT TIME ZONE 'Africa/Nairobi')
          AT TIME ZONE 'Africa/Nairobi');
$$;

REVOKE ALL ON FUNCTION public.nairobi_month_start(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.nairobi_month_start(timestamptz)
  TO anon, authenticated, service_role;

-- ─── 2. Internal User Entitlement Resolver (DB-only; revoked from clients) ───

CREATE OR REPLACE FUNCTION public._resolve_user_entitlement_internal(
  p_user_id uuid
)
RETURNS TABLE (
  user_id                     uuid,
  subscription_id             uuid,
  raw_status                  text,
  effective_status            text,
  subscribed_plan_name        text,
  effective_plan_name         text,
  effective_plan_display_name text,
  tier_rank                   integer,
  is_paid_entitled            boolean,
  in_grace_period             boolean,
  is_suspended                boolean,
  can_write                   boolean,
  is_admin_override           boolean,
  billing_cycle               text,
  trial_ends_at               timestamptz,
  current_period_start        timestamptz,
  current_period_end          timestamptz,
  grace_ends_at               timestamptz,
  cancel_at_period_end        boolean,
  pending_plan_name           text,
  credit_balance_kes          integer,
  max_shops                   integer,
  max_products_per_shop       integer,
  max_staff_per_shop          integer,
  max_sales_per_month         integer,
  max_rooms_per_shop          integer,
  max_categories_per_owner    integer,
  features                    jsonb,
  quota_month_start           timestamptz,
  quota_timezone              text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now           timestamptz := now();
  v_sub           public.subscriptions%ROWTYPE;
  v_sub_found     boolean     := false;
  v_sub_plan      public.subscription_plans%ROWTYPE;
  v_free_plan     public.subscription_plans%ROWTYPE;
  v_eff_plan      public.subscription_plans%ROWTYPE;
  v_pending_name  text        := NULL;
  v_eff_status    text        := 'free';
  v_is_paid       boolean     := false;
  v_in_grace      boolean     := false;
  v_is_suspended  boolean     := false;
  v_can_write     boolean     := true;
  v_is_override   boolean     := false;
  v_custom        jsonb       := NULL;
  v_max_shops     integer;
  v_max_products  integer;
  v_max_staff     integer;
  v_max_sales     integer;
  v_max_rooms     integer;
  v_max_cats      integer;
  v_features      jsonb;
BEGIN
  -- Load canonical 'free' plan baseline (fallback to legacy 'trial' if absent)
  SELECT * INTO v_free_plan
    FROM public.subscription_plans
   WHERE name = 'free'
   LIMIT 1;

  IF NOT FOUND THEN
    SELECT * INTO v_free_plan
      FROM public.subscription_plans
     WHERE name = 'trial'
     LIMIT 1;
  END IF;

  -- Load user's subscription if present
  IF p_user_id IS NOT NULL THEN
    SELECT * INTO v_sub
      FROM public.subscriptions
     WHERE public.subscriptions.user_id = p_user_id
     LIMIT 1;
    v_sub_found := FOUND;
  END IF;

  IF NOT v_sub_found THEN
    v_eff_plan := v_free_plan;
    RETURN QUERY SELECT
      p_user_id,
      NULL::uuid,
      'free'::text,
      'free'::text,
      'free'::text,
      'free'::text,
      COALESCE(v_eff_plan.display_name, 'Free'),
      COALESCE(v_eff_plan.tier_rank, 0),
      false,
      false,
      false,
      true,
      false,
      'monthly'::text,
      NULL::timestamptz,
      NULL::timestamptz,
      NULL::timestamptz,
      NULL::timestamptz,
      false,
      NULL::text,
      0,
      COALESCE(v_eff_plan.max_shops, 1),
      COALESCE(v_eff_plan.max_products_per_shop, 50),
      COALESCE(v_eff_plan.max_staff_per_shop, 3),
      COALESCE(v_eff_plan.max_sales_per_month, 100),
      COALESCE(v_eff_plan.max_rooms_per_shop, 5),
      COALESCE(v_eff_plan.max_categories_per_owner, 10),
      COALESCE(v_eff_plan.features, '{"reports":false,"activity_log":false,"customer_debt_tracking":false,"data_export":false,"multi_shop":false,"priority_support":false}'::jsonb),
      public.nairobi_month_start(v_now),
      'Africa/Nairobi'::text;
    RETURN;
  END IF;

  SELECT * INTO v_sub_plan
    FROM public.subscription_plans
   WHERE id = v_sub.plan_id;

  IF v_sub.pending_plan_id IS NOT NULL THEN
    SELECT sp.name INTO v_pending_name
      FROM public.subscription_plans sp
     WHERE sp.id = v_sub.pending_plan_id;
  END IF;

  v_is_override := (v_sub.status = 'admin_override' OR v_sub.is_admin_override = true);
  v_custom := v_sub.custom_limits;

  -- Evaluate effective lifecycle state strictly against now()
  IF v_sub.status = 'suspended' THEN
    v_eff_status   := 'suspended';
    v_eff_plan     := v_free_plan;
    v_is_paid      := false;
    v_in_grace     := false;
    v_is_suspended := true;
    v_can_write    := false;

  ELSIF v_is_override THEN
    v_eff_status := 'admin_override';
    IF v_sub_plan.id IS NOT NULL THEN
      v_eff_plan := v_sub_plan;
    ELSE
      v_eff_plan := v_free_plan;
    END IF;
    v_is_paid    := true;

  ELSIF v_sub.status = 'active'
        AND (v_sub.current_period_end IS NULL OR v_sub.current_period_end > v_now)
        AND COALESCE(v_sub_plan.price_kes, 0) > 0 THEN
    -- H-04: Preserve legacy behavior where active rows with NULL current_period_end
    -- remain active until Phase B/E backfills and validates NOT NULL timestamps.
    v_eff_status := 'active';
    v_eff_plan   := v_sub_plan;
    v_is_paid    := true;

  ELSIF v_sub.status = 'cancelled'
        AND v_sub.current_period_end IS NOT NULL
        AND v_sub.current_period_end > v_now
        AND COALESCE(v_sub_plan.price_kes, 0) > 0 THEN
    -- Cancelled paid subscriptions retain full paid access until current_period_end
    v_eff_status := 'cancelled';
    v_eff_plan   := v_sub_plan;
    v_is_paid    := true;

  ELSIF v_sub.status = 'trial'
        AND COALESCE(v_sub_plan.price_kes, 0) > 0
        AND (v_sub.trial_ends_at IS NULL OR v_sub.trial_ends_at > v_now) THEN
    -- H-04: Preserve legacy behavior for paid trials with NULL trial_ends_at until
    -- Phase B/E remediation completes.
    v_eff_status := 'trial';
    v_eff_plan   := v_sub_plan;
    v_is_paid    := true;

  ELSIF v_sub.status IN ('past_due', 'grace_period')
        AND v_sub.grace_ends_at IS NOT NULL
        AND v_sub.grace_ends_at > v_now
        AND COALESCE(v_sub_plan.price_kes, 0) > 0 THEN
    v_eff_status := v_sub.status;
    v_eff_plan   := v_sub_plan;
    v_is_paid    := true;
    v_in_grace   := true;

  ELSIF v_sub.status = 'free'
        OR (v_sub.status = 'trial' AND COALESCE(v_sub_plan.price_kes, 0) = 0) THEN
    v_eff_status := 'free';
    v_eff_plan   := v_free_plan;
    v_is_paid    := false;

  ELSE
    -- Expired or any timestamp-lapsed paid/trial/cancelled/grace state
    v_eff_status := 'expired';
    v_eff_plan   := v_free_plan;
    v_is_paid    := false;
  END IF;

  v_max_shops    := COALESCE(v_eff_plan.max_shops, 1);
  v_max_products := COALESCE(v_eff_plan.max_products_per_shop, 50);
  v_max_staff    := COALESCE(v_eff_plan.max_staff_per_shop, 3);
  v_max_sales    := COALESCE(v_eff_plan.max_sales_per_month, 100);
  v_max_rooms    := COALESCE(v_eff_plan.max_rooms_per_shop, 5);
  v_max_cats     := COALESCE(v_eff_plan.max_categories_per_owner, 10);

  -- Apply per-subscription grandfathering custom_limits ONLY while paid-entitled.
  -- Regex capped at 1..9 digits (<= 999,999,999) to prevent int32 overflow (22003).
  IF v_is_paid AND v_custom IS NOT NULL AND jsonb_typeof(v_custom) = 'object' THEN
    IF (v_custom ? 'max_shops') AND (v_custom->>'max_shops') ~ '^[0-9]{1,9}$' THEN
      v_max_shops := GREATEST(v_max_shops, (v_custom->>'max_shops')::integer);
    END IF;
    IF (v_custom ? 'max_products_per_shop') AND (v_custom->>'max_products_per_shop') ~ '^[0-9]{1,9}$' THEN
      v_max_products := GREATEST(v_max_products, (v_custom->>'max_products_per_shop')::integer);
    END IF;
    IF (v_custom ? 'max_staff_per_shop') AND (v_custom->>'max_staff_per_shop') ~ '^[0-9]{1,9}$' THEN
      v_max_staff := GREATEST(v_max_staff, (v_custom->>'max_staff_per_shop')::integer);
    END IF;
    IF (v_custom ? 'max_sales_per_month') AND (v_custom->>'max_sales_per_month') ~ '^[0-9]{1,9}$' THEN
      v_max_sales := GREATEST(v_max_sales, (v_custom->>'max_sales_per_month')::integer);
    END IF;
    IF (v_custom ? 'max_rooms_per_shop') AND (v_custom->>'max_rooms_per_shop') ~ '^[0-9]{1,9}$' THEN
      v_max_rooms := GREATEST(v_max_rooms, (v_custom->>'max_rooms_per_shop')::integer);
    END IF;
    IF (v_custom ? 'max_categories_per_owner') AND (v_custom->>'max_categories_per_owner') ~ '^[0-9]{1,9}$' THEN
      v_max_cats := GREATEST(v_max_cats, (v_custom->>'max_categories_per_owner')::integer);
    END IF;
  END IF;

  IF v_is_suspended THEN
    v_features := '{"reports":false,"activity_log":false,"customer_debt_tracking":false,"data_export":false,"multi_shop":false,"priority_support":false}'::jsonb;
  ELSE
    v_features := COALESCE(
      v_eff_plan.features,
      '{"reports":false,"activity_log":false,"customer_debt_tracking":false,"data_export":false,"multi_shop":false,"priority_support":false}'::jsonb
    );
  END IF;

  RETURN QUERY SELECT
    v_sub.user_id,
    v_sub.id,
    v_sub.status,
    v_eff_status,
    CASE WHEN v_sub_plan.name = 'trial' AND COALESCE(v_sub_plan.price_kes, 0) = 0
         THEN 'free'::text
         ELSE COALESCE(v_sub_plan.name, 'free'::text)
    END,
    CASE WHEN v_eff_plan.name = 'trial' AND COALESCE(v_eff_plan.price_kes, 0) = 0
         THEN 'free'::text
         ELSE COALESCE(v_eff_plan.name, 'free'::text)
    END,
    COALESCE(v_eff_plan.display_name, 'Free'),
    COALESCE(v_eff_plan.tier_rank, 0),
    v_is_paid,
    v_in_grace,
    v_is_suspended,
    v_can_write,
    v_is_override,
    COALESCE(v_sub.billing_cycle, 'monthly'),
    v_sub.trial_ends_at,
    v_sub.current_period_start,
    v_sub.current_period_end,
    v_sub.grace_ends_at,
    (v_sub.cancel_at_period_end OR v_sub.status = 'cancelled'),
    v_pending_name,
    COALESCE(v_sub.credit_balance_kes, 0),
    v_max_shops,
    v_max_products,
    v_max_staff,
    v_max_sales,
    v_max_rooms,
    v_max_cats,
    v_features,
    public.nairobi_month_start(v_now),
    'Africa/Nairobi'::text;
END;
$$;

REVOKE ALL ON FUNCTION public._resolve_user_entitlement_internal(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. Public User Entitlement RPC (Caller-Scoped) ──────────────────────────

CREATE OR REPLACE FUNCTION public.resolve_user_entitlement(
  p_user_id uuid DEFAULT auth.uid()
)
RETURNS TABLE (
  user_id                     uuid,
  subscription_id             uuid,
  raw_status                  text,
  effective_status            text,
  subscribed_plan_name        text,
  effective_plan_name         text,
  effective_plan_display_name text,
  tier_rank                   integer,
  is_paid_entitled            boolean,
  in_grace_period             boolean,
  is_suspended                boolean,
  can_write                   boolean,
  is_admin_override           boolean,
  billing_cycle               text,
  trial_ends_at               timestamptz,
  current_period_start        timestamptz,
  current_period_end          timestamptz,
  grace_ends_at               timestamptz,
  cancel_at_period_end        boolean,
  pending_plan_name           text,
  credit_balance_kes          integer,
  max_shops                   integer,
  max_products_per_shop       integer,
  max_staff_per_shop          integer,
  max_sales_per_month         integer,
  max_rooms_per_shop          integer,
  max_categories_per_owner    integer,
  features                    jsonb,
  quota_month_start           timestamptz,
  quota_timezone              text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_target uuid := COALESCE(p_user_id, auth.uid());
BEGIN
  -- Defense-in-depth (L-02): authenticated role MUST have a JWT sub claim
  IF current_setting('role', true) = 'authenticated' AND v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  -- Authenticated callers may only inspect their own entitlement;
  -- service_role / server calls (auth.uid() IS NULL) may inspect any target.
  IF v_caller IS NOT NULL AND v_target IS DISTINCT FROM v_caller THEN
    RAISE EXCEPTION 'Not authorized to inspect another user''s entitlement'
      USING ERRCODE = '42501';
  END IF;

  IF v_target IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY SELECT * FROM public._resolve_user_entitlement_internal(v_target);
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_user_entitlement(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_user_entitlement(uuid) TO authenticated, service_role;

-- ─── 4. Public Shop Entitlement RPC (shop_members-Authorized) ────────────────

CREATE OR REPLACE FUNCTION public.resolve_shop_entitlement(
  p_shop_id uuid
)
RETURNS TABLE (
  shop_id                     uuid,
  billing_owner_id            uuid,
  subscription_id             uuid,
  raw_status                  text,
  effective_status            text,
  subscribed_plan_name        text,
  effective_plan_name         text,
  effective_plan_display_name text,
  tier_rank                   integer,
  is_paid_entitled            boolean,
  in_grace_period             boolean,
  is_suspended                boolean,
  can_write                   boolean,
  is_admin_override           boolean,
  billing_cycle               text,
  trial_ends_at               timestamptz,
  current_period_start        timestamptz,
  current_period_end          timestamptz,
  grace_ends_at               timestamptz,
  cancel_at_period_end        boolean,
  pending_plan_name           text,
  credit_balance_kes          integer,
  max_shops                   integer,
  max_products_per_shop       integer,
  max_staff_per_shop          integer,
  max_sales_per_month         integer,
  max_rooms_per_shop          integer,
  max_categories_per_owner    integer,
  features                    jsonb,
  quota_month_start           timestamptz,
  quota_timezone              text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller           uuid := auth.uid();
  v_owner_id         uuid;
  v_is_billing_owner boolean;
BEGIN
  IF current_setting('role', true) = 'authenticated' AND v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_shop_id IS NULL THEN
    RAISE EXCEPTION 'Shop ID is required' USING ERRCODE = '22023';
  END IF;

  -- Authenticated callers MUST be a member of the target shop (shop_members truth)
  IF v_caller IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.shop_members sm
     WHERE sm.shop_id = p_shop_id
       AND sm.user_id = v_caller
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- Resolve billing owner: prefer shops.billing_owner_id, fall back deterministically
  -- to the earliest owner in shop_members (M-01: created_at ASC, id ASC).
  SELECT s.billing_owner_id INTO v_owner_id
    FROM public.shops s
   WHERE s.id = p_shop_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Shop not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_owner_id IS NULL THEN
    SELECT sm.user_id INTO v_owner_id
      FROM public.shop_members sm
     WHERE sm.shop_id = p_shop_id
       AND sm.role = 'owner'
     ORDER BY sm.created_at ASC, sm.id ASC
     LIMIT 1;
  END IF;

  -- H-01: Only server/service_role callers (v_caller IS NULL) or the shop's
  -- actual billing owner receive private billing metadata. Staff and non-billing
  -- co-owners receive redacted billing columns while retaining effective limits.
  v_is_billing_owner := (v_caller IS NULL OR (v_owner_id IS NOT NULL AND v_caller = v_owner_id));

  RETURN QUERY
  SELECT
    p_shop_id,
    CASE WHEN v_is_billing_owner THEN v_owner_id ELSE NULL::uuid END,
    CASE WHEN v_is_billing_owner THEN e.subscription_id ELSE NULL::uuid END,
    CASE WHEN v_is_billing_owner THEN e.raw_status ELSE e.effective_status END,
    e.effective_status,
    CASE WHEN v_is_billing_owner THEN e.subscribed_plan_name ELSE e.effective_plan_name END,
    e.effective_plan_name,
    e.effective_plan_display_name,
    e.tier_rank,
    e.is_paid_entitled,
    e.in_grace_period,
    e.is_suspended,
    e.can_write,
    CASE WHEN v_is_billing_owner THEN e.is_admin_override ELSE false END,
    CASE WHEN v_is_billing_owner THEN e.billing_cycle ELSE NULL::text END,
    CASE WHEN v_is_billing_owner THEN e.trial_ends_at ELSE NULL::timestamptz END,
    CASE WHEN v_is_billing_owner THEN e.current_period_start ELSE NULL::timestamptz END,
    CASE WHEN v_is_billing_owner THEN e.current_period_end ELSE NULL::timestamptz END,
    CASE WHEN v_is_billing_owner THEN e.grace_ends_at ELSE NULL::timestamptz END,
    CASE WHEN v_is_billing_owner THEN e.cancel_at_period_end ELSE false END,
    CASE WHEN v_is_billing_owner THEN e.pending_plan_name ELSE NULL::text END,
    CASE WHEN v_is_billing_owner THEN e.credit_balance_kes ELSE 0 END,
    e.max_shops,
    e.max_products_per_shop,
    e.max_staff_per_shop,
    e.max_sales_per_month,
    e.max_rooms_per_shop,
    e.max_categories_per_owner,
    e.features,
    e.quota_month_start,
    e.quota_timezone
  FROM public._resolve_user_entitlement_internal(v_owner_id) e;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_shop_entitlement(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_shop_entitlement(uuid) TO authenticated, service_role;

-- ─── 5. Boolean Feature Helper for RLS Policies & RPCs ───────────────────────

CREATE OR REPLACE FUNCTION public.shop_has_feature(
  p_shop_id uuid,
  p_feature text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller   uuid := auth.uid();
  v_owner_id uuid;
  v_allowed  boolean := false;
BEGIN
  IF current_setting('role', true) = 'authenticated' AND v_caller IS NULL THEN
    RETURN false;
  END IF;

  IF p_shop_id IS NULL OR p_feature IS NULL OR btrim(p_feature) = '' THEN
    RETURN false;
  END IF;

  IF v_caller IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.shop_members sm
    WHERE sm.shop_id = p_shop_id AND sm.user_id = v_caller
  ) THEN
    RETURN false;
  END IF;

  SELECT s.billing_owner_id INTO v_owner_id
    FROM public.shops s
   WHERE s.id = p_shop_id;

  IF v_owner_id IS NULL THEN
    SELECT sm.user_id INTO v_owner_id
      FROM public.shop_members sm
     WHERE sm.shop_id = p_shop_id AND sm.role = 'owner'
     ORDER BY sm.created_at ASC, sm.id ASC
     LIMIT 1;
  END IF;

  IF v_owner_id IS NULL THEN
    RETURN false;
  END IF;

  -- M-03: Explicitly guard against suspension and non-boolean JSONB values (no 22P02 crash)
  SELECT CASE
           WHEN e.is_suspended THEN false
           WHEN jsonb_typeof(e.features -> p_feature) = 'boolean'
             THEN (e.features ->> p_feature)::boolean
           ELSE false
         END
    INTO v_allowed
    FROM public._resolve_user_entitlement_internal(v_owner_id) e;

  RETURN COALESCE(v_allowed, false);
END;
$$;

REVOKE ALL ON FUNCTION public.shop_has_feature(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.shop_has_feature(uuid, text) TO authenticated, service_role;

-- ─── 6. Fix F-01: Auto-populate shops.billing_owner_id & shops.plan on INSERT ─

CREATE OR REPLACE FUNCTION public.shops_init_plan_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_owner uuid;
  v_plan  text;
BEGIN
  -- During Expand, legacy setup_owner_shop / create_additional_shop do not yet
  -- pass billing_owner_id explicitly; default from auth.uid() when available.
  v_owner := COALESCE(NEW.billing_owner_id, auth.uid());
  IF NEW.billing_owner_id IS NULL AND v_owner IS NOT NULL THEN
    NEW.billing_owner_id := v_owner;
  END IF;

  IF v_owner IS NOT NULL THEN
    SELECT e.effective_plan_name INTO v_plan
      FROM public._resolve_user_entitlement_internal(v_owner) e;
    IF v_plan IN ('free', 'pro', 'ultra_pro', 'free_forever') THEN
      NEW.plan := v_plan;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shops_init_plan ON public.shops;
CREATE TRIGGER trg_shops_init_plan
  BEFORE INSERT ON public.shops
  FOR EACH ROW
  EXECUTE FUNCTION public.shops_init_plan_on_insert();

-- ─── 7. Fix F-03: Sync shops.plan Compatibility Mirror via Resolver ──────────

CREATE OR REPLACE FUNCTION public.sync_shops_plan_on_subscription_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_eff_plan text;
BEGIN
  SELECT e.effective_plan_name INTO v_eff_plan
    FROM public._resolve_user_entitlement_internal(NEW.user_id) e;

  v_eff_plan := CASE
    WHEN v_eff_plan IN ('pro', 'ultra_pro', 'free_forever') THEN v_eff_plan
    ELSE 'free'
  END;

  -- Update all shops billed to this owner (falling back to shop_members owners
  -- where billing_owner_id has not yet been backfilled in Phase B).
  UPDATE public.shops
     SET plan = v_eff_plan
   WHERE billing_owner_id = NEW.user_id
      OR (
        billing_owner_id IS NULL
        AND id IN (
          SELECT sm.shop_id
            FROM public.shop_members sm
           WHERE sm.user_id = NEW.user_id
             AND sm.role = 'owner'
        )
      );

  RETURN NEW;
END;
$$;

COMMIT;
