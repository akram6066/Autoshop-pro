-- 20261126110000_function_execute_and_search_path_hardening.sql
--
-- Database security phase 2: EXECUTE privileges and search_path of the
-- SECURITY DEFINER functions, plus the accept_shop_invite authentication guard.
--
-- ROOT CAUSE OF THE PRIVILEGE FINDINGS. On Supabase every function created in
-- `public` is granted to anon, authenticated and service_role by DEFAULT
-- PRIVILEGES, in addition to the built-in PUBLIC execute. "REVOKE ... FROM
-- PUBLIC" therefore does NOT remove the explicit anon grant. Earlier
-- migrations revoked from PUBLIC only, so the anon grant survived:
--
--   prune_old_data()          042 revoked PUBLIC + authenticated and granted
--                             service_role "only"; anon still executes it. It
--                             DELETEs audit_logs / sync_queue / shop_invites
--                             rows past their retention window, with no check.
--   refresh_sales_summary()   013 revoked PUBLIC, granted authenticated; anon
--                             still executes it: an unauthenticated caller can
--                             trigger REFRESH MATERIALIZED VIEW CONCURRENTLY
--                             on demand (cost / denial of service).
--   expire_trials()           PUBLIC + anon + authenticated all execute a
--                             function that expires subscriptions and
--                             downgrades every owner's shops to 'free'. No
--                             caller exists in the application; it is
--                             superseded by expire_stale_subscriptions()
--                             (063) and was only ever run by pg_cron.
--   log_rate_limit_event()    anyone can insert admin_logs rows with an
--                             arbitrary user_id / path / ip (log forging and
--                             log flooding). No caller exists in the app.
--
-- The remaining application RPCs (accept/reject/create invite, setup_owner_shop,
-- manage_product, bulk_delete_products, void_sale, get_* reports, ...) refuse an
-- anonymous caller inside their body, but still carried PUBLIC + anon EXECUTE.
-- An anonymous REST call must be refused by the privilege check, not only by
-- the first line of the body: that is the pattern already used by
-- 20261113190000 for record_sale / record_customer_payment.
--
-- accept_shop_invite compared the invite e-mail with
--   (SELECT email FROM auth.users WHERE id = auth.uid())
-- using "!=". When that subquery is NULL (no session, or a signed-in user whose
-- auth.users.email is NULL, e.g. phone sign-in) the comparison is NULL and the
-- IF is skipped, so the e-mail ownership check did not run:
--   * anonymous: stopped only by shop_members.user_id NOT NULL (an accident);
--   * signed in with a NULL e-mail: no e-mail check, the caller joined the shop
--     of ANY pending invite whose id they hold, with the invite's role.
-- Now: no session is refused first, and the comparison is IS DISTINCT FROM.
--
-- SEARCH_PATH. 31 SECURITY DEFINER functions had no search_path of their own
-- and resolved unqualified objects through the CALLER's path (pg_temp is
-- searched first for relations). Not reachable through PostgREST, which cannot
-- set search_path or create temp objects, but a defence-in-depth gap for any
-- direct database session. Each gets "public, pg_temp" (pg_temp explicitly
-- last). Two more (get_product_analytics, get_product_size_analytics) had the
-- bare "public", which still searches pg_temp first for relations, and name their
-- tables unqualified: same change (section 2b). Only functions with NO search_path setting are changed, so a
-- protection that is already there is never overwritten. No body of these
-- functions calls an extension-schema function, so "public, pg_temp" is enough.
-- NOTE: CREATE OR REPLACE resets a function's SET options; a later migration
-- that re-creates one of these functions must restate its search_path.
--
-- DELIBERATELY NOT CHANGED (see the report that accompanies this migration):
--   * check_is_owner_by_email: the password-reset form committed on the current
--     branch still calls it BEFORE login, so anon must keep EXECUTE until that
--     frontend is replaced (follow-up migration, deploy order matters).
--   * log_security_event: anonymous logging of AUTH_FAILURE / SUSPICIOUS_REQUEST
--     / RATE_LIMIT_EXCEEDED is its purpose (LoginForm logs before sign-in).
--   * auth_role, auth_shop_id, is_shop_owner, is_shopmate_of_owner: evaluated by
--     RLS policies defined for PUBLIC, so anon needs EXECUTE (they return NULL /
--     false for anon). auth_shop_ids / auth_role_in_shop are the same family.
--   * Trigger functions: PostgreSQL checks EXECUTE only when CREATE TRIGGER runs,
--     not when a trigger fires, and a trigger function cannot be called
--     directly; their grants do not matter.
--
-- Signatures, bodies (except accept_shop_invite's marked blocks), owners and
-- RLS are untouched. service_role keeps every EXECUTE it had. Recovery:
-- forward-fix (re-GRANT to the role that lost access).
--
-- The migration refuses to run, changing nothing, if any function it names is
-- missing or if accept_shop_invite is not the body it was written against.

BEGIN;

-- ─── 0. Preconditions (fail loudly; never skip a missing signature) ───────────
DO $$
DECLARE
  v_sig text;
  v_all text[] := ARRAY[
    'public.accept_shop_invite(uuid)',
    'public.apply_stock_deltas(uuid)',
    'public.audit_customer_change()',
    'public.audit_invite_change()',
    'public.audit_member_change()',
    'public.audit_product_change()',
    'public.audit_sale_deletion()',
    'public.audit_stock_adjustment()',
    'public.audit_variant_change()',
    'public.auth_role()',
    'public.auth_role_in_shop(uuid)',
    'public.auth_shop_id()',
    'public.auth_shop_ids()',
    'public.bulk_delete_products(uuid,uuid[])',
    'public.check_is_owner_by_email(text)',
    'public.create_additional_shop(text,text)',
    'public.create_shop_invite(uuid,text,public.user_role)',
    'public.expire_trials()',
    'public.get_low_stock_products(uuid)',
    'public.get_shop_team(uuid)',
    'public.handle_new_subscription()',
    'public.handle_new_user()',
    'public.log_audit_event(uuid,text,text,uuid,jsonb,text)',
    'public.log_rate_limit_event(uuid,text,text)',
    'public.log_security_event(text,jsonb,text)',
    'public.prevent_inventory_movement_mutation()',
    'public.prune_old_data()',
    'public.refresh_sales_summary()',
    'public.reject_shop_invite(uuid)',
    'public.setup_owner_shop(uuid,text,text,text)',
    'public.switch_active_shop(uuid)',
    'public.trigger_check_stock_levels()',
    'public.manage_product(text,jsonb)',
    'public.void_sale(uuid,uuid)',
    'public.owner_delete_shop(uuid)'
  ];
BEGIN
  FOREACH v_sig IN ARRAY v_all LOOP
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'Precondition failed: % does not exist (nothing changed)', v_sig;
    END IF;
    -- A signature-specific REVOKE cannot reach a stale overload of the same
    -- name (which would stay executable by anon), so any second definition
    -- stops the migration instead of being silently skipped.
    IF (SELECT count(*) FROM pg_proc
         WHERE pronamespace = 'public'::regnamespace
           AND proname = split_part(substring(v_sig FROM 8), '(', 1)) <> 1 THEN
      RAISE EXCEPTION 'Precondition failed: expected exactly one public.%() but found an overload (nothing changed)',
        split_part(substring(v_sig FROM 8), '(', 1);
    END IF;
  END LOOP;

  -- get_product_analytics / get_product_size_analytics / get_sales_summary
  -- have long signatures and are addressed by name: same exactly-one rule.
  FOREACH v_sig IN ARRAY ARRAY['get_product_analytics', 'get_product_size_analytics', 'get_sales_summary']
  LOOP
    IF (SELECT count(*) FROM pg_proc
         WHERE pronamespace = 'public'::regnamespace AND proname = v_sig) <> 1 THEN
      RAISE EXCEPTION 'Precondition failed: expected exactly one public.%() (nothing changed)', v_sig;
    END IF;
  END LOOP;

  -- Either the 057_invite_expiry body (first run) or this migration's own body
  -- (re-run: the file is idempotent). Anything else is an unknown definition.
  IF position(
       'IF v_invite.email != (SELECT email FROM auth.users WHERE id = auth.uid()) THEN'
       IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.accept_shop_invite(uuid)'::regprocedure)
     ) = 0
     AND position(
       '[invite-email:begin]'
       IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.accept_shop_invite(uuid)'::regprocedure)
     ) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: accept_shop_invite is not the 057_invite_expiry body (nothing changed)';
  END IF;
END $$;

-- ─── 1. accept_shop_invite: authenticate first, NULL-safe e-mail comparison ───
-- Body = the 057_invite_expiry.sql body, byte for byte, plus the two marked
-- edits and the search_path. SECURITY DEFINER and the signature are unchanged.
CREATE OR REPLACE FUNCTION public.accept_shop_invite(p_invite_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_invite RECORD;
BEGIN
  -- [invite-auth:begin] No session: refuse before reading or locking anything.
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  -- [invite-auth:end]

  SELECT * INTO v_invite
  FROM public.shop_invites
  WHERE id = p_invite_id AND status = 'pending'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invite not found or no longer pending';
  END IF;

  -- Enforce expiry
  IF v_invite.expires_at < now() THEN
    UPDATE public.shop_invites SET status = 'expired' WHERE id = p_invite_id;
    RAISE EXCEPTION 'This invite has expired. Ask the shop owner to send a new one.' USING ERRCODE = 'P0001';
  END IF;

  -- [invite-email:begin] "!=" is NULL when the caller's auth.users.email is NULL,
  -- which skipped this check entirely. IS DISTINCT FROM never yields NULL.
  IF v_invite.email IS DISTINCT FROM (SELECT email FROM auth.users WHERE id = auth.uid()) THEN
  -- [invite-email:end]
    RAISE EXCEPTION 'This invite was sent to a different email address' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.shop_members (shop_id, user_id, role)
  VALUES (v_invite.shop_id, auth.uid(), v_invite.role)
  ON CONFLICT (shop_id, user_id) DO UPDATE SET role = EXCLUDED.role;

  UPDATE public.shop_invites
  SET status = 'accepted', accepted_at = now()
  WHERE id = p_invite_id;

  UPDATE public.profiles
  SET shop_id = v_invite.shop_id, role = v_invite.role
  WHERE id = auth.uid();
END;
$$;

-- ─── 2. search_path for SECURITY DEFINER functions that have none ─────────────
-- (accept_shop_invite got its own in step 1: 1 + 30 = the 31 that had none.)
DO $$
DECLARE
  v_sig  text;
  v_pin  text[] := ARRAY[
    'public.apply_stock_deltas(uuid)',
    'public.audit_customer_change()',
    'public.audit_invite_change()',
    'public.audit_member_change()',
    'public.audit_product_change()',
    'public.audit_sale_deletion()',
    'public.audit_stock_adjustment()',
    'public.audit_variant_change()',
    'public.auth_role()',
    'public.auth_role_in_shop(uuid)',
    'public.auth_shop_id()',
    'public.auth_shop_ids()',
    'public.bulk_delete_products(uuid,uuid[])',
    'public.check_is_owner_by_email(text)',
    'public.create_additional_shop(text,text)',
    'public.create_shop_invite(uuid,text,public.user_role)',
    'public.expire_trials()',
    'public.get_low_stock_products(uuid)',
    'public.get_shop_team(uuid)',
    'public.handle_new_subscription()',
    'public.handle_new_user()',
    'public.log_audit_event(uuid,text,text,uuid,jsonb,text)',
    'public.log_rate_limit_event(uuid,text,text)',
    'public.log_security_event(text,jsonb,text)',
    'public.prevent_inventory_movement_mutation()',
    'public.refresh_sales_summary()',
    'public.reject_shop_invite(uuid)',
    'public.setup_owner_shop(uuid,text,text,text)',
    'public.switch_active_shop(uuid)',
    'public.trigger_check_stock_levels()'
  ];
BEGIN
  FOREACH v_sig IN ARRAY v_pin LOOP
    -- Never overwrite a search_path that is already set.
    IF NOT EXISTS (
      SELECT 1
        FROM pg_proc p, unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
       WHERE p.oid = to_regprocedure(v_sig) AND c LIKE 'search_path=%'
    ) THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', v_sig);
    END IF;
  END LOOP;
END $$;

-- ─── 2b. search_path "public" alone still searches pg_temp FIRST for relations ─
-- get_product_analytics and get_product_size_analytics (SECURITY DEFINER) name
-- sales, sale_items, products, product_variants and shop_members WITHOUT a
-- schema, including in their membership check, so a temp table of the same name
-- would be read instead. Same change, same neutral behaviour: pg_temp last.
-- Only an exact "search_path=public" is replaced. The other SECURITY DEFINER
-- functions that carry "public" qualify every relation and are left as they are.
DO $$
DECLARE
  v_fn  text;
  v_oid regprocedure;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['get_product_analytics', 'get_product_size_analytics']
  LOOP
    SELECT p.oid::regprocedure INTO v_oid
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn
       AND p.proconfig = ARRAY['search_path=public']::text[];
    IF v_oid IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', v_oid);
    END IF;
  END LOOP;
END $$;

-- ─── 3. EXECUTE: signed-in application RPCs (authenticated + service_role) ────
-- REVOKE FROM PUBLIC alone leaves the default-privilege anon grant, so anon is
-- named. authenticated and service_role are restated: they already held it.
REVOKE EXECUTE ON FUNCTION public.accept_shop_invite(uuid)                              FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.apply_stock_deltas(uuid)                              FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.bulk_delete_products(uuid, uuid[])                    FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.create_additional_shop(text, text)                    FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.create_shop_invite(uuid, text, public.user_role)      FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_low_stock_products(uuid)                          FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_shop_team(uuid)                                   FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.log_audit_event(uuid, text, text, uuid, jsonb, text)  FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.manage_product(text, jsonb)                           FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.owner_delete_shop(uuid)                               FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.refresh_sales_summary()                               FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.reject_shop_invite(uuid)                              FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.setup_owner_shop(uuid, text, text, text)              FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.switch_active_shop(uuid)                              FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.void_sale(uuid, uuid)                                 FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.accept_shop_invite(uuid)                              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_stock_deltas(uuid)                              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_delete_products(uuid, uuid[])                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_additional_shop(text, text)                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_shop_invite(uuid, text, public.user_role)      TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_low_stock_products(uuid)                          TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_shop_team(uuid)                                   TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.log_audit_event(uuid, text, text, uuid, jsonb, text)  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.manage_product(text, jsonb)                           TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.owner_delete_shop(uuid)                               TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.refresh_sales_summary()                               TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reject_shop_invite(uuid)                              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.setup_owner_shop(uuid, text, text, text)              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.switch_active_shop(uuid)                              TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.void_sale(uuid, uuid)                                 TO authenticated, service_role;

-- The three report RPCs have long argument lists; they are the only definition
-- of their name (checked in step 0), so they are addressed through their
-- regprocedure rather than a hand-copied signature.
DO $$
DECLARE
  v_fn text;
  v_oid regprocedure;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['get_product_analytics', 'get_product_size_analytics', 'get_sales_summary']
  LOOP
    SELECT p.oid::regprocedure INTO v_oid
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', v_oid);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_oid);
  END LOOP;
END $$;

-- ─── 4. EXECUTE: jobs and internal logging (service_role only) ────────────────
REVOKE EXECUTE ON FUNCTION public.prune_old_data()                       FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.expire_trials()                        FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.log_rate_limit_event(uuid, text, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.prune_old_data()                        TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_trials()                         TO service_role;
GRANT EXECUTE ON FUNCTION public.log_rate_limit_event(uuid, text, text)  TO service_role;

COMMIT;
