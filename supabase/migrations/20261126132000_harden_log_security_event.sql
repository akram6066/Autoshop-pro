-- 20261126132000_harden_log_security_event.sql
--
-- log_security_event(text, jsonb, text): bounded, private, still callable by anon.
--
-- HOW IT IS USED. LoginForm (browser, BEFORE sign-in, anon key) calls
-- logger.security() -> rpc("log_security_event") on a failed login, so the
-- function MUST stay executable by anon or failed logins silently stop being
-- recorded. Anonymous callers may only log AUTH_FAILURE / SUSPICIOUS_REQUEST /
-- RATE_LIMIT_EXCEEDED; anything else is refused with 42501.
--
-- FINDINGS FIXED (phase 4 review F3, F4, F5)
--   F3  anonymous severity: an anonymous caller could still write 'critical'.
--       Anonymous events are now at most 'warning' ('info' is kept, anything
--       else becomes 'warning').
--   F4  concurrency: the 30-per-minute check was count-then-insert with no lock,
--       so N concurrent calls could all see "29" and all insert. Each bucket
--       (one shared "anonymous" bucket, one per user id) now takes a transaction
--       scoped advisory lock with pg_try_advisory_xact_lock BEFORE counting:
--       callers of one bucket are serialized and the limit is exact. If another
--       call of the same bucket holds the lock, this call is DROPPED (returns
--       normally), it never waits: a flood cannot queue up and hold pooled
--       connections, and a login failure never turns into an error. The count
--       also no longer uses IS NOT DISTINCT FROM (not index-friendly).
--   F5  privacy: the login form used to send the typed e-mail address and the
--       raw authentication error text, and an anonymous caller could store any
--       free text. Now (for ALL callers, so cached old browser bundles are
--       cleaned too):
--         * anonymous payloads keep ONLY the keys reason, code, path, method,
--           status, attempt, each reduced to a scalar of at most 64 characters;
--           everything else (e-mail, error text, passwords, ...) is discarded;
--         * signed-in payloads lose the keys email, password, error,
--           error_message, token, access_token, refresh_token, authorization,
--           cookie, secret (top level);
--         * the 4 KB cap and the severity / event_type bounds still apply.
--       The client now sends only a reason code (see authFailureReason in
--       src/app/(auth)/login/components/authUtils.ts). Existing rows are NOT
--       rewritten here; see supabase/proposals/20261126142000_scrub_security_event_pii.sql.
--
-- UNCHANGED: signature (p_event_type text, p_payload jsonb, p_severity text DEFAULT
-- 'warning'), SECURITY DEFINER, search_path = public, pg_temp (restated:
-- CREATE OR REPLACE resets it), EXECUTE grants (it keeps the ACL), the anonymous
-- allow-list and its 42501 refusal.
--
-- REMAINING TRADE-OFFS (documented in docs/security-event-logging-proposal.md):
--   * the anonymous bucket is shared: an attacker can use the 30 slots a minute
--     and suppress other anonymous events; with the try-lock, near-simultaneous
--     legitimate calls can also be dropped. The structural fix is a server route
--     with a per-IP limit and a revoke of anon EXECUTE;
--   * the lock-contention drop path cannot be exercised on PGlite (one session);
--     it is argued from pg_try_advisory_xact_lock semantics and the lock itself is
--     tested.
--
-- Refuses to run (changing nothing) if the function is not the 023 definition or a
-- previous version of this migration. Idempotent, atomic.

BEGIN;

DO $$
DECLARE
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.log_security_event(text,jsonb,text)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.log_security_event(text,jsonb,text) does not exist (nothing changed)';
  END IF;
  IF position('Anonymous logging only allowed for security events' IN v_src) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: log_security_event is not a known definition (nothing changed)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.log_security_event(
  p_event_type text,
  p_payload    jsonb,
  p_severity   text DEFAULT 'warning'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allowed_types text[] := ARRAY['AUTH_FAILURE', 'SUSPICIOUS_REQUEST', 'RATE_LIMIT_EXCEEDED'];
  v_uid           uuid   := auth.uid();
  v_recent        bigint;
  v_payload       jsonb;
  v_severity      text   := p_severity;
BEGIN
  IF (p_event_type IS NULL OR NOT (p_event_type = ANY(v_allowed_types))) AND v_uid IS NULL THEN
    RAISE EXCEPTION 'Anonymous logging only allowed for security events' USING ERRCODE = '42501';
  END IF;
  IF p_event_type IS NULL THEN
    RAISE EXCEPTION 'event_type is required' USING ERRCODE = '22023';
  END IF;

  -- [log-bounds:begin] One bucket per caller identity; exact, non-blocking limit.
  -- The advisory lock is transaction scoped, so it is released when this call ends.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('log_security_event:' || COALESCE(v_uid::text, 'anon'), 0)) THEN
    RETURN;  -- another call of the same bucket is in flight: drop, never wait
  END IF;

  IF v_uid IS NULL THEN
    SELECT count(*) INTO v_recent FROM public.audit_logs
     WHERE entity_type = 'security' AND user_id IS NULL AND created_at > now() - interval '1 minute';
  ELSE
    SELECT count(*) INTO v_recent FROM public.audit_logs
     WHERE entity_type = 'security' AND user_id = v_uid AND created_at > now() - interval '1 minute';
  END IF;
  IF v_recent >= 30 THEN
    RETURN;
  END IF;
  -- [log-bounds:end]

  -- [log-privacy:begin] Never persist e-mail addresses, passwords, tokens or raw
  -- authentication error text.
  v_payload := COALESCE(p_payload, '{}'::jsonb);
  IF jsonb_typeof(v_payload) <> 'object' THEN
    v_payload := '{}'::jsonb;
  END IF;
  IF v_uid IS NULL THEN
    -- Anonymous: allow-list of keys, scalar values only, 64 characters at most.
    SELECT COALESCE(jsonb_object_agg(e.key, left(e.value #>> '{}', 64)), '{}'::jsonb)
      INTO v_payload
      FROM jsonb_each(v_payload) e
     WHERE e.key IN ('reason', 'code', 'path', 'method', 'status', 'attempt')
       AND jsonb_typeof(e.value) IN ('string', 'number', 'boolean');
  ELSE
    v_payload := v_payload - ARRAY['email', 'password', 'error', 'error_message', 'token',
                                   'access_token', 'refresh_token', 'authorization', 'cookie', 'secret'];
  END IF;
  -- [log-privacy:end]

  -- Text length, not pg_column_size(): the latter is the COMPRESSED size and a
  -- repetitive 200 KB blob measures ~2 KB.
  IF octet_length(v_payload::text) > 4096 THEN
    v_payload := jsonb_build_object('truncated', true, 'original_bytes', octet_length(v_payload::text));
  END IF;

  -- Severity: anonymous callers may log info or warning only; signed-in callers
  -- keep info / warning / critical. Anything else becomes warning.
  IF v_severity IS NULL OR v_severity NOT IN ('info', 'warning', 'critical') THEN
    v_severity := 'warning';
  END IF;
  IF v_uid IS NULL AND v_severity = 'critical' THEN
    v_severity := 'warning';
  END IF;

  INSERT INTO public.audit_logs (
    shop_id, user_id, event_type, entity_type, entity_id,
    payload, severity, ip_address
  )
  VALUES (
    NULL, -- Security events might not be tied to a shop yet
    v_uid,
    left(p_event_type, 64),
    'security',
    '00000000-0000-0000-0000-000000000000'::uuid,
    v_payload,
    v_severity,
    inet_client_addr()::text
  );
END;
$$;

COMMIT;
