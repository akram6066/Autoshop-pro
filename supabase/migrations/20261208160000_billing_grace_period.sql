-- =============================================================================
-- 20261208160000_billing_grace_period.sql
--
-- A paid plan that was not renewed on time keeps its paid limits for a grace window
-- (days, app_settings key 'billing' -> grace_days, default 3, capped 0..30) instead of
-- dropping to Free the second the period ends. M-Pesa is manual, so a day of delay is
-- common. The resolver reports in_grace_period during the window and the expiry job only
-- expires after it. 'cancelled' (the user chose to leave) gets no grace.
-- Paid trials keep their existing 24h rule.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public._billing_grace()
RETURNS interval
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT make_interval(days => LEAST(30, GREATEST(0, COALESCE(
    (SELECT CASE WHEN jsonb_typeof(value->'grace_days') = 'number'
                 THEN (value->>'grace_days')::numeric::int END
       FROM public.app_settings WHERE key = 'billing'), 3))));
$$;

REVOKE ALL ON FUNCTION public._billing_grace() FROM PUBLIC, anon, authenticated;

INSERT INTO public.app_settings (key, value)
VALUES ('billing', '{"grace_days": 3}'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public._resolve_user_entitlement_internal(p_user_id uuid)
 RETURNS TABLE(user_id uuid, subscription_id uuid, raw_status text, effective_status text, subscribed_plan_name text, effective_plan_name text, effective_plan_display_name text, tier_rank integer, is_paid_entitled boolean, in_grace_period boolean, is_suspended boolean, can_write boolean, is_admin_override boolean, billing_cycle text, trial_ends_at timestamp with time zone, current_period_start timestamp with time zone, current_period_end timestamp with time zone, grace_ends_at timestamp with time zone, cancel_at_period_end boolean, pending_plan_name text, credit_balance_kes integer, max_shops integer, max_products_per_shop integer, max_staff_per_shop integer, max_sales_per_month integer, max_rooms_per_shop integer, max_categories_per_owner integer, features jsonb, quota_month_start timestamp with time zone, quota_timezone text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_grace interval := public._billing_grace();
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
      COALESCE(v_eff_plan.max_staff_per_shop, 2),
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
        AND (v_sub.current_period_end IS NULL OR v_sub.current_period_end + v_grace > v_now)
        AND COALESCE(v_sub_plan.price_kes, 0) > 0 THEN
    -- H-04: Preserve legacy behavior where active rows with NULL current_period_end
    -- remain active until Phase B/E backfills and validates NOT NULL timestamps.
    v_eff_status := 'active';
    v_eff_plan   := v_sub_plan;
    v_is_paid    := true;
    -- Past the period end but inside the grace window: still paid, flagged so the UI can warn.
    v_in_grace   := (v_sub.current_period_end IS NOT NULL AND v_sub.current_period_end <= v_now);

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
  v_max_staff    := COALESCE(v_eff_plan.max_staff_per_shop, 2);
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
$function$;

CREATE OR REPLACE FUNCTION public.expire_stale_subscriptions()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_count integer := 0;
  r       RECORD;
BEGIN
  -- 1. Active subscriptions past current_period_end
  FOR r IN
    SELECT id FROM public.subscriptions
     WHERE status = 'active'
       AND current_period_end IS NOT NULL
       AND current_period_end < now() - public._billing_grace()
       AND is_admin_override = false
  LOOP
    UPDATE public.subscriptions
       SET status = 'expired', updated_at = now()
     WHERE id = r.id
       AND status = 'active'
       AND current_period_end IS NOT NULL
       AND current_period_end < now() - public._billing_grace()
       AND is_admin_override = false;
    IF FOUND THEN
      v_count := v_count + 1;
      PERFORM public._record_expiry_event(r.id, 'active');
    END IF;
  END LOOP;

  -- 2. Paid-plan trials that ended more than 24 hours ago without payment
  FOR r IN
    SELECT s.id FROM public.subscriptions s
      JOIN public.subscription_plans sp ON sp.id = s.plan_id
     WHERE s.status = 'trial'
       AND s.trial_ends_at IS NOT NULL
       AND s.trial_ends_at < now() - INTERVAL '24 hours'
       AND sp.price_kes > 0
       AND s.is_admin_override = false
  LOOP
    UPDATE public.subscriptions AS s
       SET status = 'expired', updated_at = now()
      FROM public.subscription_plans sp
     WHERE s.id = r.id
       AND sp.id = s.plan_id
       AND s.status = 'trial'
       AND s.trial_ends_at IS NOT NULL
       AND s.trial_ends_at < now() - INTERVAL '24 hours'
       AND sp.price_kes > 0
       AND s.is_admin_override = false;
    IF FOUND THEN
      v_count := v_count + 1;
      PERFORM public._record_expiry_event(r.id, 'trial');
    END IF;
  END LOOP;

  -- 3. Cancelled subscriptions past current_period_end
  FOR r IN
    SELECT id FROM public.subscriptions
     WHERE status = 'cancelled'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
       AND is_admin_override = false
  LOOP
    UPDATE public.subscriptions
       SET status = 'expired', updated_at = now()
     WHERE id = r.id
       AND status = 'cancelled'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
       AND is_admin_override = false;
    IF FOUND THEN
      v_count := v_count + 1;
      PERFORM public._record_expiry_event(r.id, 'cancelled');
    END IF;
  END LOOP;

  RETURN v_count;
END;
$function$;

COMMIT;
