-- =============================================================================
-- 20261209130000_revenue_backed_by_payments.sql
--
-- MRR / ARR must only count money that was actually collected. Admins can activate or extend
-- a paid plan by hand (no payment row), and those subscriptions were being counted as
-- recurring revenue. Now a subscription counts toward MRR only when a verified, completed
-- M-Pesa payment falls inside its current billing period (plus the configured grace days).
-- Hand-activated ones are reported separately as subscriptions.unbacked.
--
-- Rollback: re-apply admin_dashboard_overview from 20261209110000, then DROP FUNCTION
--           public._sub_payment_backed(uuid, text).
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public._sub_payment_backed(p_user_id uuid, p_cycle text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mpesa_payments m
     WHERE m.user_id = p_user_id
       AND m.status = 'completed'
       AND m.completed_at IS NOT NULL
       AND m.completed_at > now()
             - (CASE WHEN p_cycle = 'annual' THEN interval '365 days' ELSE interval '30 days' END)
             - public._billing_grace()
  );
$$;
REVOKE EXECUTE ON FUNCTION public._sub_payment_backed(uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_dashboard_overview(
  p_admin_id uuid,
  p_from timestamptz,
  p_to timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_from   timestamptz := COALESCE(p_from, now() - interval '30 days');
  v_to     timestamptz := COALESCE(p_to, now());
  v_month  timestamptz := date_trunc('month', now());
  v_bucket text;
  v_out    jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  IF v_to < v_from THEN
    RAISE EXCEPTION 'Invalid date range' USING ERRCODE = '22023';
  END IF;
  v_bucket := CASE WHEN v_to - v_from <= interval '92 days' THEN 'day' ELSE 'month' END;

  SELECT jsonb_build_object(
    'range', jsonb_build_object('from', v_from, 'to', v_to, 'bucket', v_bucket),
    'businesses', (
      SELECT jsonb_build_object(
        'total',      count(*) FILTER (WHERE deleted_at IS NULL),
        'active',     count(*) FILTER (WHERE deleted_at IS NULL AND suspended_at IS NULL),
        'suspended',  count(*) FILTER (WHERE deleted_at IS NULL AND suspended_at IS NOT NULL),
        'deleted',    count(*) FILTER (WHERE deleted_at IS NOT NULL),
        'newInRange', count(*) FILTER (WHERE created_at >= v_from AND created_at <= v_to),
        'newThisMonth', count(*) FILTER (WHERE created_at >= v_month)
      ) FROM public.shops
    ),
    'users', (
      SELECT jsonb_build_object(
        'total',        (SELECT count(*) FROM public.profiles),
        'newInRange',   (SELECT count(*) FROM public.profiles WHERE created_at >= v_from AND created_at <= v_to),
        'newThisMonth', (SELECT count(*) FROM public.profiles WHERE created_at >= v_month),
        'active30d',    (SELECT count(*) FROM auth.users WHERE last_sign_in_at >= now() - interval '30 days')
      )
    ),
    'subscriptions', (
      SELECT jsonb_build_object(
        'active',    count(*) FILTER (WHERE s.status = 'active'),
        'trial',     count(*) FILTER (WHERE s.status = 'trial' AND COALESCE(p.price_kes, 0) > 0),
        'free',      count(*) FILTER (WHERE s.status = 'free' OR (s.status = 'trial' AND COALESCE(p.price_kes, 0) = 0)),
        'expired',   count(*) FILTER (WHERE s.status = 'expired'),
        'cancelled', count(*) FILTER (WHERE s.status = 'cancelled'),
        'adminOverride', count(*) FILTER (WHERE s.is_admin_override),
        -- Paying plan, active, but no verified payment covers the current period (an admin
        -- activated or extended it by hand). Counted as active, never as recurring revenue.
        'unbacked', count(*) FILTER (
          WHERE s.status = 'active' AND NOT s.is_admin_override AND COALESCE(p.price_kes, 0) > 0
            AND (s.current_period_end IS NULL OR s.current_period_end > now())
            AND NOT public._sub_payment_backed(s.user_id, s.billing_cycle))
      )
      FROM public.subscriptions s
      LEFT JOIN public.subscription_plans p ON p.id = s.plan_id
    ),
    -- Paying subscriptions by plan and cycle: MRR/ARR are computed from this in the app with
    -- the same pricing function customers are charged with.
    'paidMix', COALESCE((
      SELECT jsonb_agg(to_jsonb(m)) FROM (
        SELECT p.name AS plan, p.display_name, p.price_kes, p.annual_discount_pct AS discount_pct,
               s.billing_cycle AS cycle, count(*)::int AS count
          FROM public.subscriptions s
          JOIN public.subscription_plans p ON p.id = s.plan_id
         WHERE s.status = 'active' AND s.is_admin_override = false
           AND p.price_kes > 0
           AND (s.current_period_end IS NULL OR s.current_period_end > now())
           AND public._sub_payment_backed(s.user_id, s.billing_cycle)
         GROUP BY p.name, p.display_name, p.price_kes, p.annual_discount_pct, s.billing_cycle
      ) m
    ), '[]'::jsonb),
    'planDistribution', COALESCE((
      SELECT jsonb_agg(to_jsonb(d)) FROM (
        SELECT p.name AS plan, p.display_name, count(*)::int AS count
          FROM public.subscriptions s
          JOIN public.subscription_plans p ON p.id = s.plan_id
         GROUP BY p.name, p.display_name, p.price_kes
         ORDER BY p.price_kes
      ) d
    ), '[]'::jsonb),
    'revenue', (
      SELECT jsonb_build_object(
        'total',         COALESCE(sum(amount_kes) FILTER (WHERE status = 'completed'), 0),
        'inRange',       COALESCE(sum(amount_kes) FILTER (WHERE status = 'completed' AND completed_at >= v_from AND completed_at <= v_to), 0),
        'pendingCount',  count(*) FILTER (WHERE status = 'pending'),
        'pendingAmount', COALESCE(sum(amount_kes) FILTER (WHERE status = 'pending'), 0),
        'heldCount',     count(*) FILTER (WHERE status = 'held'),
        'failedInRange', count(*) FILTER (WHERE status IN ('failed', 'cancelled') AND created_at >= v_from AND created_at <= v_to)
      ) FROM public.mpesa_payments
    ),
    'revenueByMonth', COALESCE((
      SELECT jsonb_agg(to_jsonb(r) ORDER BY r.month) FROM (
        SELECT to_char(date_trunc('month', completed_at), 'YYYY-MM') AS month,
               sum(amount_kes)::bigint AS amount, count(*)::int AS payments
          FROM public.mpesa_payments
         WHERE status = 'completed' AND completed_at >= date_trunc('month', now()) - interval '11 months'
         GROUP BY 1
      ) r
    ), '[]'::jsonb),
    'businessGrowth', COALESCE((
      SELECT jsonb_agg(to_jsonb(g) ORDER BY g.bucket) FROM (
        SELECT date_trunc(v_bucket, created_at) AS bucket, count(*)::int AS count
          FROM public.shops WHERE created_at >= v_from AND created_at <= v_to
         GROUP BY 1
      ) g
    ), '[]'::jsonb),
    'userGrowth', COALESCE((
      SELECT jsonb_agg(to_jsonb(g) ORDER BY g.bucket) FROM (
        SELECT date_trunc(v_bucket, created_at) AS bucket, count(*)::int AS count
          FROM public.profiles WHERE created_at >= v_from AND created_at <= v_to
         GROUP BY 1
      ) g
    ), '[]'::jsonb),
    'activityTrend', COALESCE((
      SELECT jsonb_agg(to_jsonb(g) ORDER BY g.bucket) FROM (
        SELECT date_trunc(v_bucket, created_at) AS bucket, count(*)::int AS count
          FROM public.sales WHERE created_at >= v_from AND created_at <= v_to
         GROUP BY 1
      ) g
    ), '[]'::jsonb),
    'trialFunnel', (
      SELECT jsonb_build_object(
        'started', count(DISTINCT e.user_id),
        'converted', count(DISTINCT e.user_id) FILTER (WHERE EXISTS (
          SELECT 1 FROM public.subscription_events c
           WHERE c.user_id = e.user_id AND c.event_type = 'payment_activated' AND c.created_at >= e.created_at
        ))
      )
      FROM public.subscription_events e
      WHERE e.event_type = 'trial_started' AND e.created_at >= v_from AND e.created_at <= v_to
    ),
    'churn', (
      SELECT jsonb_build_object(
        'cancelled', count(*) FILTER (WHERE event_type = 'cancelled'),
        'expired',   count(*) FILTER (WHERE event_type = 'expired')
      )
      FROM public.subscription_events WHERE created_at >= v_from AND created_at <= v_to
    ),
    'recent', jsonb_build_object(
      'businesses', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT id, name, created_at, suspended_at FROM public.shops WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 5) x), '[]'::jsonb),
      'users', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT p.id, p.full_name, u.email, p.created_at FROM public.profiles p LEFT JOIN auth.users u ON u.id = p.id ORDER BY p.created_at DESC LIMIT 5) x), '[]'::jsonb),
      'subscriptions', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT e.event_type, e.to_status, e.created_at, pr.full_name FROM public.subscription_events e LEFT JOIN public.profiles pr ON pr.id = e.user_id ORDER BY e.created_at DESC LIMIT 5) x), '[]'::jsonb),
      'payments', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT id, status, amount_kes, target_plan_name, created_at FROM public.mpesa_payments ORDER BY created_at DESC LIMIT 5) x), '[]'::jsonb),
      'adminActions', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT action, target_type, severity, created_at, admin_role FROM public.admin_audit_log ORDER BY created_at DESC LIMIT 5) x), '[]'::jsonb),
      'securityEvents', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
        SELECT action, target_type, severity, created_at FROM public.admin_audit_log WHERE severity IN ('warning', 'critical') ORDER BY created_at DESC LIMIT 5) x), '[]'::jsonb)
    )
  ) INTO v_out;

  RETURN v_out;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_dashboard_overview(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_dashboard_overview(uuid, timestamptz, timestamptz) TO service_role;

COMMIT;
