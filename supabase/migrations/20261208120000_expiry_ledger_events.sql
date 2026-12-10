-- =============================================================================
-- 20261208120000_expiry_ledger_events.sql
--
-- expire_stale_subscriptions() now records an 'expired' ledger event
-- (subscription_events, actor 'system') for every subscription it expires.
-- The insert is idempotent (one event per subscription per period end) and sits
-- in its own exception block: a ledger problem only logs a warning and never
-- stops the daily expiry job.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public._record_expiry_event(p_sub_id uuid, p_from_status text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.subscription_events (
    account_ref, subscription_id, user_id, event_type, from_status, to_status,
    from_plan_id, to_plan_id, actor_type, idempotency_key, metadata
  )
  SELECT s.user_id, s.id, s.user_id, 'expired', p_from_status, 'expired',
         s.plan_id, s.plan_id, 'system',
         'expire:' || s.id::text || ':' || COALESCE(s.current_period_end, s.trial_ends_at, s.updated_at)::text,
         jsonb_build_object('period_end', s.current_period_end, 'trial_ends_at', s.trial_ends_at)
    FROM public.subscriptions s
   WHERE s.id = p_sub_id
  ON CONFLICT (idempotency_key) DO NOTHING;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'expiry ledger event failed for subscription %: %', p_sub_id, SQLERRM;
END;
$$;

REVOKE ALL ON FUNCTION public._record_expiry_event(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._record_expiry_event(uuid, text) TO service_role;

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
       AND current_period_end < now()
       AND is_admin_override = false
  LOOP
    UPDATE public.subscriptions
       SET status = 'expired', updated_at = now()
     WHERE id = r.id
       AND status = 'active'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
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
