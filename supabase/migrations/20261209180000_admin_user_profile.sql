-- =============================================================================
-- 20261209180000_admin_user_profile.sql
--
-- admin_user_profile(admin, user): everything the admin "user profile" page shows, in one
-- read-only call: account facts (registered, last sign-in, suspension), platform role, every
-- business the person belongs to (role, plan, trash / suspended state) and the audit entries
-- that targeted this account. Authorizes on platform_admins (any platform admin may read; the
-- page and actions apply the finer role permissions). service_role only; no writes.
--
-- Rollback: DROP FUNCTION public.admin_user_profile(uuid, uuid);
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_user_profile(p_admin_id uuid, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
    RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT jsonb_build_object(
    'user', (
      SELECT jsonb_build_object(
               'id', u.id, 'email', u.email, 'fullName', pr.full_name,
               'registeredAt', COALESCE(pr.created_at, u.created_at),
               'lastSignInAt', u.last_sign_in_at,
               'emailConfirmed', (u.email_confirmed_at IS NOT NULL),
               'suspended', (u.banned_until IS NOT NULL AND u.banned_until > now()))
        FROM auth.users u LEFT JOIN public.profiles pr ON pr.id = u.id WHERE u.id = p_user_id),
    'adminRole', (
      SELECT jsonb_build_object('role', pa.role, 'grantedAt', pa.granted_at, 'grantedBy', pa.granted_by)
        FROM public.platform_admins pa WHERE pa.user_id = p_user_id),
    'businesses', COALESCE((SELECT jsonb_agg(to_jsonb(b)) FROM (
      SELECT s.id, s.name, sm.role, sm.created_at AS joined_at, s.plan,
             s.deleted_at, s.suspended_at, COALESCE(s.billing_owner_id = p_user_id, false) AS billed_to_user
        FROM public.shop_members sm
        JOIN public.shops s ON s.id = sm.shop_id
       WHERE sm.user_id = p_user_id
       ORDER BY (s.deleted_at IS NOT NULL), sm.created_at LIMIT 100) b), '[]'::jsonb),
    'subscription', (
      SELECT jsonb_build_object('status', sb.status, 'plan', pl.display_name,
                                'periodEnd', sb.current_period_end, 'trialEndsAt', sb.trial_ends_at)
        FROM public.subscriptions sb LEFT JOIN public.subscription_plans pl ON pl.id = sb.plan_id
       WHERE sb.user_id = p_user_id),
    'history', COALESCE((SELECT jsonb_agg(to_jsonb(h)) FROM (
      SELECT action, reason, severity, admin_role, created_at
        FROM public.admin_audit_log WHERE target_id = p_user_id::text
       ORDER BY created_at DESC LIMIT 20) h), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_user_profile(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_user_profile(uuid, uuid) TO service_role;

COMMIT;
