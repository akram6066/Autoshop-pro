-- ─────────────────────────────────────────────────────────────────────────────
-- 20261206110000_admin_paginated_queries_and_indexes.sql
--
-- Eliminates 1,000-row GoTrue/PostgREST truncation, .in() URI-length overflows,
-- and multi-round-trip waterfalls across the Admin Console by providing
-- service_role-only, admin-verified, paginated SQL RPCs and composite indexes:
--   * admin_get_dashboard_stats(p_admin_id)
--   * admin_list_users(p_admin_id, p_search, p_page, p_page_size)
--   * admin_list_shops(p_admin_id, p_deleted, p_page, p_page_size)
--   * admin_list_subscriptions(p_admin_id, p_page, p_page_size)
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 1. Composite & Partial Indexes for Admin Queries ────────────────────────
CREATE INDEX IF NOT EXISTS idx_admin_logs_level_created_at
  ON public.admin_logs (level, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_logs_cat_level_created_at
  ON public.admin_logs (category, level, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_subscriptions_active_period_end
  ON public.subscriptions (current_period_end)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_shops_active_created_at
  ON public.shops (created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_shops_deleted_deleted_at
  ON public.shops (deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

-- ─── Internal admin-check helper ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._assert_platform_admin(p_admin_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_admin boolean;
BEGIN
  IF p_admin_id IS NULL THEN
    RAISE EXCEPTION 'Platform admin id is required' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(is_admin, false) INTO v_is_admin
    FROM public.profiles
   WHERE id = p_admin_id;
  IF NOT FOUND OR NOT v_is_admin THEN
    RAISE EXCEPTION 'Forbidden: platform admin required' USING ERRCODE = '42501';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._assert_platform_admin(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 2. Single-RPC Admin Dashboard Stats ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_dashboard_stats(p_admin_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_yesterday timestamptz := now() - interval '24 hours';
  v_week_ago  timestamptz := now() - interval '7 days';
  v_next_week timestamptz := now() + interval '7 days';
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);

  RETURN jsonb_build_object(
    'totalUsers',      (SELECT count(*)::int FROM public.profiles),
    'totalShops',      (SELECT count(*)::int FROM public.shops WHERE deleted_at IS NULL),
    'unreadInquiries', (SELECT count(*)::int FROM public.contact_inquiries WHERE status = 'new'),
    'errors24h',       (SELECT count(*)::int FROM public.admin_logs WHERE level = 'error' AND created_at >= v_yesterday),
    'newUsersWeek',    (SELECT count(*)::int FROM public.profiles WHERE created_at >= v_week_ago),
    'activeSubs',      (SELECT count(*)::int FROM public.subscriptions WHERE status = 'active'),
    'expiringSoon',    (SELECT count(*)::int FROM public.subscriptions WHERE status = 'active' AND current_period_end <= v_next_week),
    'recentLogs',      COALESCE((
      SELECT jsonb_agg(to_jsonb(l))
        FROM (
          SELECT id, category, level, message, path, created_at
            FROM public.admin_logs
           ORDER BY created_at DESC
           LIMIT 8
        ) l
    ), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_dashboard_stats(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_dashboard_stats(uuid) TO service_role;

-- ─── 3. Paginated Admin Users List (joins auth.users + public.profiles) ──────
CREATE OR REPLACE FUNCTION public.admin_list_users(
  p_admin_id  uuid,
  p_search    text DEFAULT '',
  p_page      integer DEFAULT 1,
  p_page_size integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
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

  IF v_q <> '' THEN
    v_pattern := '%' || regexp_replace(v_q, '([%_\\])', '\\\1', 'g') || '%';
  END IF;

  SELECT count(*) INTO v_total
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.id = u.id
   WHERE v_pattern IS NULL
      OR COALESCE(p.full_name, '') ILIKE v_pattern ESCAPE '\'
      OR COALESCE(u.email, '')     ILIKE v_pattern ESCAPE '\';

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows
    FROM (
      SELECT u.id,
             u.email,
             p.full_name,
             COALESCE(p.is_admin, false) AS is_admin,
             COALESCE(p.created_at, u.created_at, now()) AS created_at
        FROM auth.users u
        LEFT JOIN public.profiles p ON p.id = u.id
       WHERE v_pattern IS NULL
          OR COALESCE(p.full_name, '') ILIKE v_pattern ESCAPE '\'
          OR COALESCE(u.email, '')     ILIKE v_pattern ESCAPE '\'
       ORDER BY COALESCE(p.created_at, u.created_at, now()) DESC, u.id DESC
       LIMIT v_limit
      OFFSET v_offset
    ) r;

  RETURN jsonb_build_object(
    'total', v_total,
    'rows',  v_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_users(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_users(uuid, text, integer, integer) TO service_role;

-- ─── 4. Paginated Admin Shops List ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_list_shops(
  p_admin_id  uuid,
  p_deleted   boolean DEFAULT false,
  p_page      integer DEFAULT 1,
  p_page_size integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit         integer := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
  v_offset        integer := (GREATEST(COALESCE(p_page, 1), 1) - 1) * v_limit;
  v_active_count  bigint;
  v_deleted_count bigint;
  v_rows          jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);

  SELECT count(*) FILTER (WHERE deleted_at IS NULL),
         count(*) FILTER (WHERE deleted_at IS NOT NULL)
    INTO v_active_count, v_deleted_count
    FROM public.shops;

  IF COALESCE(p_deleted, false) THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows
      FROM (
        SELECT s.id,
               s.name,
               s.address,
               s.deleted_at,
               s.deleted_by,
               COALESCE(dp.full_name, 'Admin') AS deleted_by_name
          FROM public.shops s
          LEFT JOIN public.profiles dp ON dp.id = s.deleted_by
         WHERE s.deleted_at IS NOT NULL
         ORDER BY s.deleted_at DESC, s.id DESC
         LIMIT v_limit
        OFFSET v_offset
      ) r;
  ELSE
    SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows
      FROM (
        SELECT s.id,
               s.name,
               s.address,
               s.created_at,
               (
                 SELECT COALESCE(op.full_name, 'Unknown')
                   FROM public.shop_members sm
                   LEFT JOIN public.profiles op ON op.id = sm.user_id
                  WHERE sm.shop_id = s.id AND sm.role = 'owner'
                  ORDER BY sm.created_at ASC
                  LIMIT 1
               ) AS owner_name,
               (
                 SELECT count(*)::int
                   FROM public.shop_members sm2
                  WHERE sm2.shop_id = s.id
               ) AS member_count
          FROM public.shops s
         WHERE s.deleted_at IS NULL
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT v_limit
        OFFSET v_offset
      ) r;
  END IF;

  RETURN jsonb_build_object(
    'activeCount',  v_active_count,
    'deletedCount', v_deleted_count,
    'rows',         v_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_shops(uuid, boolean, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_shops(uuid, boolean, integer, integer) TO service_role;

-- ─── 5. Paginated Admin Subscriptions List ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_list_subscriptions(
  p_admin_id  uuid,
  p_page      integer DEFAULT 1,
  p_page_size integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_limit  integer := LEAST(GREATEST(COALESCE(p_page_size, 25), 1), 100);
  v_offset integer := (GREATEST(COALESCE(p_page, 1), 1) - 1) * v_limit;
  v_total  bigint;
  v_counts jsonb;
  v_rows   jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);

  SELECT count(*) INTO v_total FROM public.subscriptions;

  SELECT COALESCE(jsonb_object_agg(status, cnt), '{}'::jsonb) INTO v_counts
    FROM (
      SELECT status, count(*)::int AS cnt
        FROM public.subscriptions
       GROUP BY status
    ) g;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows
    FROM (
      SELECT s.id,
             s.user_id,
             s.status,
             s.trial_ends_at,
             s.current_period_end,
             s.is_admin_override,
             s.notes,
             s.created_at,
             COALESCE(p.full_name, 'Unknown') AS user_name,
             COALESCE(u.email, '—') AS user_email,
             CASE
               WHEN sp.id IS NOT NULL THEN jsonb_build_object(
                 'display_name', sp.display_name,
                 'price_kes',    sp.price_kes
               )
               ELSE NULL
             END AS subscription_plans
        FROM public.subscriptions s
        LEFT JOIN public.subscription_plans sp ON sp.id = s.plan_id
        LEFT JOIN public.profiles p ON p.id = s.user_id
        LEFT JOIN auth.users u ON u.id = s.user_id
       ORDER BY s.created_at DESC, s.id DESC
       LIMIT v_limit
      OFFSET v_offset
    ) r;

  RETURN jsonb_build_object(
    'total',  v_total,
    'counts', v_counts,
    'rows',   v_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_subscriptions(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_subscriptions(uuid, integer, integer) TO service_role;

COMMIT;
