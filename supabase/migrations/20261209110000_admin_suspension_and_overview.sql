-- =============================================================================
-- 20261209110000_admin_suspension_and_overview.sql
--
-- 1. Business suspension that is actually ENFORCED: shops.suspended_* columns plus a
--    BEFORE INSERT guard on the tables where a shop creates new activity. A suspended
--    business can still be read; it cannot record sales, add products/customers/stock
--    movements/purchases/rooms/members. (The entitlement resolver's can_write flag was
--    not enforced anywhere, so it is not relied on.)
-- 2. Read-only aggregate functions for the super-admin pages (service role only):
--    dashboard overview, payments list, audit list, business 360, user search.
--
-- Rollback: DROP the functions below, the trigger/guard functions, the three shops columns.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Suspension
-- ---------------------------------------------------------------------------
ALTER TABLE public.shops
  ADD COLUMN IF NOT EXISTS suspended_at     timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_reason text,
  ADD COLUMN IF NOT EXISTS suspended_by     uuid;

CREATE INDEX IF NOT EXISTS idx_shops_suspended ON public.shops (suspended_at) WHERE suspended_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.block_writes_when_shop_suspended()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.shops s
     WHERE s.id = NEW.shop_id AND s.suspended_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'shop_suspended: this business is suspended. Contact support.'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.block_writes_when_shop_suspended() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.inventory_movements
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.rooms
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.shop_members
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.customer_payments
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();

-- ---------------------------------------------------------------------------
-- 2a. Dashboard overview (one round trip, aggregated in SQL)
-- ---------------------------------------------------------------------------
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
        'adminOverride', count(*) FILTER (WHERE s.is_admin_override)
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

-- ---------------------------------------------------------------------------
-- 2b. Payments list (paginated, searchable, phone masked)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_list_payments(
  p_admin_id uuid,
  p_status text DEFAULT NULL,
  p_search text DEFAULT '',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_q       text := btrim(COALESCE(p_search, ''));
  v_pattern text;
  v_limit   integer := LEAST(GREATEST(COALESCE(p_page_size, 25), 1), 100);
  v_offset  integer := (GREATEST(COALESCE(p_page, 1), 1) - 1) * v_limit;
  v_total   bigint;
  v_rows    jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  IF p_status IS NOT NULL AND p_status NOT IN ('pending', 'completed', 'failed', 'cancelled', 'held', 'refunded') THEN
    RAISE EXCEPTION 'Invalid status' USING ERRCODE = '22023';
  END IF;
  IF v_q <> '' THEN
    v_pattern := '%' || regexp_replace(v_q, '([%_\\])', '\\\1', 'g') || '%';
  END IF;

  SELECT count(*) INTO v_total
    FROM public.mpesa_payments m
    LEFT JOIN auth.users u ON u.id = m.user_id
   WHERE (p_status IS NULL OR m.status = p_status)
     AND (v_pattern IS NULL
          OR COALESCE(m.mpesa_receipt_number, '') ILIKE v_pattern ESCAPE '\'
          OR COALESCE(m.checkout_request_id, '')  ILIKE v_pattern ESCAPE '\'
          OR COALESCE(u.email, '')                ILIKE v_pattern ESCAPE '\');

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows FROM (
    SELECT m.id, m.created_at, m.completed_at, m.status, m.amount_kes, m.mpesa_receipt_number AS receipt,
           m.checkout_request_id, m.target_plan_name, m.billing_cycle, m.intent_type,
           m.hold_reason, m.result_desc, m.verification_source, m.verified_at,
           'M-Pesa'::text AS provider,
           CASE WHEN m.phone_number IS NULL THEN NULL
                ELSE left(m.phone_number, 5) || '****' || right(m.phone_number, 2) END AS phone_masked,
           m.user_id, u.email, pr.full_name,
           (SELECT string_agg(s.name, ', ' ORDER BY s.name)
              FROM (SELECT name FROM public.shops WHERE billing_owner_id = m.user_id AND deleted_at IS NULL ORDER BY name LIMIT 3) s) AS businesses
      FROM public.mpesa_payments m
      LEFT JOIN auth.users u ON u.id = m.user_id
      LEFT JOIN public.profiles pr ON pr.id = m.user_id
     WHERE (p_status IS NULL OR m.status = p_status)
       AND (v_pattern IS NULL
            OR COALESCE(m.mpesa_receipt_number, '') ILIKE v_pattern ESCAPE '\'
            OR COALESCE(m.checkout_request_id, '')  ILIKE v_pattern ESCAPE '\'
            OR COALESCE(u.email, '')                ILIKE v_pattern ESCAPE '\')
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT v_limit OFFSET v_offset
  ) r;

  RETURN jsonb_build_object('total', v_total, 'rows', v_rows);
END;
$$;

-- ---------------------------------------------------------------------------
-- 2c. Audit trail list (filters + pagination)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_list_audit(
  p_admin_id uuid,
  p_action text DEFAULT NULL,
  p_actor uuid DEFAULT NULL,
  p_severity text DEFAULT NULL,
  p_target_id text DEFAULT NULL,
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL,
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_limit  integer := LEAST(GREATEST(COALESCE(p_page_size, 25), 1), 100);
  v_offset integer := (GREATEST(COALESCE(p_page, 1), 1) - 1) * v_limit;
  v_total  bigint;
  v_rows   jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);

  SELECT count(*) INTO v_total FROM public.admin_audit_log a
   WHERE (p_action IS NULL OR a.action = p_action)
     AND (p_actor IS NULL OR a.admin_id = p_actor)
     AND (p_severity IS NULL OR a.severity = p_severity)
     AND (p_target_id IS NULL OR a.target_id = p_target_id)
     AND (p_from IS NULL OR a.created_at >= p_from)
     AND (p_to IS NULL OR a.created_at <= p_to);

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows FROM (
    SELECT a.id, a.created_at, a.action, a.target_type, a.target_id, a.before_value, a.after_value,
           a.reason, a.severity, a.ip_address, a.user_agent, a.admin_id, a.admin_role,
           COALESCE(pr.full_name, u.email) AS admin_name
      FROM public.admin_audit_log a
      LEFT JOIN public.profiles pr ON pr.id = a.admin_id
      LEFT JOIN auth.users u ON u.id = a.admin_id
     WHERE (p_action IS NULL OR a.action = p_action)
       AND (p_actor IS NULL OR a.admin_id = p_actor)
       AND (p_severity IS NULL OR a.severity = p_severity)
       AND (p_target_id IS NULL OR a.target_id = p_target_id)
       AND (p_from IS NULL OR a.created_at >= p_from)
       AND (p_to IS NULL OR a.created_at <= p_to)
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT v_limit OFFSET v_offset
  ) r;

  RETURN jsonb_build_object('total', v_total, 'rows', v_rows);
END;
$$;

-- ---------------------------------------------------------------------------
-- 2d. Business 360
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_business_overview(p_admin_id uuid, p_shop_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_shop  public.shops%ROWTYPE;
  v_owner uuid;
  v_out   jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  SELECT * INTO v_shop FROM public.shops WHERE id = p_shop_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found' USING ERRCODE = 'P0002';
  END IF;

  v_owner := COALESCE(
    v_shop.billing_owner_id,
    (SELECT user_id FROM public.shop_members WHERE shop_id = p_shop_id AND role = 'owner' ORDER BY created_at LIMIT 1)
  );

  SELECT jsonb_build_object(
    'shop', jsonb_build_object(
      'id', v_shop.id, 'name', v_shop.name, 'address', v_shop.address, 'plan', v_shop.plan,
      'createdAt', v_shop.created_at, 'deletedAt', v_shop.deleted_at,
      'suspendedAt', v_shop.suspended_at, 'suspendedReason', v_shop.suspended_reason
    ),
    'owner', (
      SELECT jsonb_build_object('id', v_owner, 'name', pr.full_name, 'email', u.email,
                                'lastSignInAt', u.last_sign_in_at, 'banned', (u.banned_until IS NOT NULL AND u.banned_until > now()))
        FROM auth.users u LEFT JOIN public.profiles pr ON pr.id = u.id WHERE u.id = v_owner
    ),
    'subscription', (
      SELECT jsonb_build_object('status', s.status, 'plan', p.name, 'planName', p.display_name,
                                'priceKes', p.price_kes, 'billingCycle', s.billing_cycle,
                                'currentPeriodEnd', s.current_period_end, 'trialEndsAt', s.trial_ends_at,
                                'adminOverride', s.is_admin_override)
        FROM public.subscriptions s LEFT JOIN public.subscription_plans p ON p.id = s.plan_id
       WHERE s.user_id = v_owner
    ),
    'counts', jsonb_build_object(
      'members',   (SELECT count(*) FROM public.shop_members WHERE shop_id = p_shop_id),
      'staff',     (SELECT count(*) FROM public.shop_members WHERE shop_id = p_shop_id AND role = 'staff'),
      'locations', (SELECT count(*) FROM public.rooms WHERE shop_id = p_shop_id),
      'products',  (SELECT count(*) FROM public.products WHERE shop_id = p_shop_id AND is_archived = false),
      'customers', (SELECT count(*) FROM public.customers WHERE shop_id = p_shop_id),
      'salesTotal', (SELECT count(*) FROM public.sales WHERE shop_id = p_shop_id),
      'sales30d',   (SELECT count(*) FROM public.sales WHERE shop_id = p_shop_id AND created_at >= now() - interval '30 days')
    ),
    'lastActivityAt', GREATEST(
      (SELECT max(created_at) FROM public.sales WHERE shop_id = p_shop_id),
      (SELECT max(created_at) FROM public.stock_movements WHERE shop_id = p_shop_id)
    ),
    'members', COALESCE((SELECT jsonb_agg(to_jsonb(m)) FROM (
      SELECT sm.user_id, sm.role, pr.full_name, u.email, u.last_sign_in_at,
             (u.banned_until IS NOT NULL AND u.banned_until > now()) AS banned
        FROM public.shop_members sm
        LEFT JOIN public.profiles pr ON pr.id = sm.user_id
        LEFT JOIN auth.users u ON u.id = sm.user_id
       WHERE sm.shop_id = p_shop_id
       ORDER BY (sm.role = 'owner') DESC, sm.created_at LIMIT 50) m), '[]'::jsonb),
    'recentSales', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT id, total_amount, status, created_at FROM public.sales WHERE shop_id = p_shop_id ORDER BY created_at DESC LIMIT 10) x), '[]'::jsonb),
    'recentMovements', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT id, type, reason, created_at FROM public.stock_movements WHERE shop_id = p_shop_id ORDER BY created_at DESC LIMIT 10) x), '[]'::jsonb),
    'payments', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT id, status, amount_kes, target_plan_name, billing_cycle, mpesa_receipt_number AS receipt, created_at
        FROM public.mpesa_payments WHERE user_id = v_owner ORDER BY created_at DESC LIMIT 10) x), '[]'::jsonb),
    'subscriptionHistory', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT event_type, from_status, to_status, actor_type, created_at
        FROM public.subscription_events WHERE user_id = v_owner ORDER BY created_at DESC LIMIT 15) x), '[]'::jsonb),
    'adminHistory', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT action, reason, severity, created_at, admin_role
        FROM public.admin_audit_log WHERE target_id = p_shop_id::text ORDER BY created_at DESC LIMIT 15) x), '[]'::jsonb)
  ) INTO v_out;

  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2e. User search (name, email or business; role / status filters)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_search_users(
  p_admin_id uuid,
  p_search text DEFAULT '',
  p_role text DEFAULT NULL,      -- 'none' (no admin role) or one of the four roles
  p_status text DEFAULT NULL,    -- 'active' | 'suspended'
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 20
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_q       text := btrim(COALESCE(p_search, ''));
  v_pattern text;
  v_limit   integer := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
  v_offset  integer := (GREATEST(COALESCE(p_page, 1), 1) - 1) * v_limit;
  v_total   bigint;
  v_rows    jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'suspended') THEN
    RAISE EXCEPTION 'Invalid status' USING ERRCODE = '22023';
  END IF;
  IF p_role IS NOT NULL AND p_role NOT IN ('none', 'super_admin', 'support_admin', 'billing_admin', 'technical_admin') THEN
    RAISE EXCEPTION 'Invalid role' USING ERRCODE = '22023';
  END IF;
  IF v_q <> '' THEN
    v_pattern := '%' || regexp_replace(v_q, '([%_\\])', '\\\1', 'g') || '%';
  END IF;

  WITH base AS (
    SELECT u.id, u.email, p.full_name, COALESCE(p.created_at, u.created_at) AS created_at,
           u.last_sign_in_at, (u.banned_until IS NOT NULL AND u.banned_until > now()) AS suspended,
           pa.role AS admin_role,
           (SELECT count(*)::int FROM public.shop_members sm JOIN public.shops s ON s.id = sm.shop_id
             WHERE sm.user_id = u.id AND s.deleted_at IS NULL) AS business_count
      FROM auth.users u
      LEFT JOIN public.profiles p ON p.id = u.id
      LEFT JOIN public.platform_admins pa ON pa.user_id = u.id
     WHERE (v_pattern IS NULL
            OR COALESCE(p.full_name, '') ILIKE v_pattern ESCAPE '\'
            OR COALESCE(u.email, '')     ILIKE v_pattern ESCAPE '\'
            OR EXISTS (SELECT 1 FROM public.shop_members sm JOIN public.shops s ON s.id = sm.shop_id
                        WHERE sm.user_id = u.id AND s.name ILIKE v_pattern ESCAPE '\'))
       AND (p_role IS NULL
            OR (p_role = 'none' AND pa.user_id IS NULL)
            OR pa.role = p_role)
       AND (p_status IS NULL
            OR (p_status = 'suspended' AND u.banned_until IS NOT NULL AND u.banned_until > now())
            OR (p_status = 'active' AND (u.banned_until IS NULL OR u.banned_until <= now())))
  )
  SELECT (SELECT count(*) FROM base),
         COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
           SELECT * FROM base ORDER BY created_at DESC, id DESC LIMIT v_limit OFFSET v_offset) r), '[]'::jsonb)
    INTO v_total, v_rows;

  RETURN jsonb_build_object('total', v_total, 'rows', v_rows);
END;
$$;

-- Service role only. (Clients never call these: the server checks the admin's permission first.)
REVOKE EXECUTE ON FUNCTION public.admin_dashboard_overview(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_list_payments(uuid, text, text, integer, integer)  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_list_audit(uuid, text, uuid, text, text, timestamptz, timestamptz, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_business_overview(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_search_users(uuid, text, text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_dashboard_overview(uuid, timestamptz, timestamptz) TO service_role;
GRANT  EXECUTE ON FUNCTION public.admin_list_payments(uuid, text, text, integer, integer)  TO service_role;
GRANT  EXECUTE ON FUNCTION public.admin_list_audit(uuid, text, uuid, text, text, timestamptz, timestamptz, integer, integer) TO service_role;
GRANT  EXECUTE ON FUNCTION public.admin_business_overview(uuid, uuid) TO service_role;
GRANT  EXECUTE ON FUNCTION public.admin_search_users(uuid, text, text, text, integer, integer) TO service_role;

-- Supports the payments list and the audit filters.
CREATE INDEX IF NOT EXISTS idx_mpesa_payments_created ON public.mpesa_payments (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mpesa_payments_status_created ON public.mpesa_payments (status, created_at DESC);

COMMIT;
