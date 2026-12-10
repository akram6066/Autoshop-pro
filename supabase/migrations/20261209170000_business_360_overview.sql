-- =============================================================================
-- 20261209170000_business_360_overview.sql
--
-- admin_business_overview gains the remaining Business 360 facts: contact details, main product
-- categories (shops have no "business type" column, so the product mix is the honest proxy),
-- inventory size, per-business record counts (the measurable "resource usage": Postgres does not
-- track storage bytes per tenant), and the most recent member sign-ins. Everything that was in
-- the function stays. Same grants (service_role only); read-only.
--
-- Rollback: re-apply the previous body from 20261209110000_admin_suspension_and_overview.sql.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_business_overview(p_admin_id uuid, p_shop_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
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
    'contact', jsonb_build_object(
      'email', (SELECT email FROM auth.users WHERE id = v_owner),
      'billingPhone', (SELECT billing_phone FROM public.subscriptions WHERE user_id = v_owner)
    ),
    'categories', COALESCE((SELECT jsonb_agg(to_jsonb(c)) FROM (
      SELECT category, count(*) AS products FROM public.products
       WHERE shop_id = p_shop_id AND is_archived = false AND category IS NOT NULL
       GROUP BY category ORDER BY count(*) DESC, category LIMIT 5) c), '[]'::jsonb),
    'inventory', jsonb_build_object(
      'productLines', (SELECT count(*) FROM public.products WHERE shop_id = p_shop_id AND is_archived = false),
      'unitsInStock', COALESCE((SELECT sum(quantity) FROM public.products WHERE shop_id = p_shop_id AND is_archived = false), 0)
    ),
    'records', jsonb_build_object(
      'products',       (SELECT count(*) FROM public.products WHERE shop_id = p_shop_id),
      'sales',          (SELECT count(*) FROM public.sales WHERE shop_id = p_shop_id),
      'saleItems',      (SELECT count(*) FROM public.sale_items si JOIN public.sales sx ON sx.id = si.sale_id WHERE sx.shop_id = p_shop_id),
      'stockMovements', (SELECT count(*) FROM public.stock_movements WHERE shop_id = p_shop_id),
      'customers',      (SELECT count(*) FROM public.customers WHERE shop_id = p_shop_id)
    ),
    'recentLogins', COALESCE((SELECT jsonb_agg(to_jsonb(l)) FROM (
      SELECT sm.user_id, pr.full_name, u.email, sm.role, u.last_sign_in_at
        FROM public.shop_members sm
        JOIN auth.users u ON u.id = sm.user_id
        LEFT JOIN public.profiles pr ON pr.id = sm.user_id
       WHERE sm.shop_id = p_shop_id AND u.last_sign_in_at IS NOT NULL
       ORDER BY u.last_sign_in_at DESC LIMIT 10) l), '[]'::jsonb),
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
$function$;

COMMIT;
