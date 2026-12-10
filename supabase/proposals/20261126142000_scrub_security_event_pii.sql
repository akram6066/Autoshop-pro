-- PROPOSAL (NOT a migration; lives outside supabase/migrations on purpose).
-- 20261126142000_scrub_security_event_pii.sql   (phase 5 / review F5)
--
-- One-off clean-up of audit_logs rows written BEFORE migration 20261126132000:
-- failed-login events stored the typed e-mail address and the raw auth error text
-- (payload { email, error }). The new log_security_event stops storing them; this
-- removes what is already there, keeping a reason code so the rows stay useful.
--
-- WHY IT IS NOT A MIGRATION. It rewrites existing evidence rows in production data.
-- That is a decision for the owner (retention / data-protection policy, backups
-- first), so it ships as a proposal, not as something `db push` would run.
--
-- WHAT IT DOES, for rows with entity_type = 'security' only:
--   * sets payload.reason from the stored error text when it is recognisable
--     (invalid login -> invalid_credentials, too many / rate limit -> rate_limited,
--      banned -> user_banned, timeout -> timeout, network words -> network,
--      otherwise 'other') unless a reason is already present;
--   * removes the keys email, password, error, error_message, token, access_token,
--     refresh_token, authorization, cookie, secret.
-- Nothing else in the row (event_type, severity, timestamps) is touched. Other
-- event types (shop audit events) are not touched.
--
-- BEFORE RUNNING (SQL Editor, role postgres):
--   SELECT count(*) FROM public.audit_logs WHERE entity_type = 'security'
--     AND payload ?| ARRAY['email','password','error','error_message','token','access_token','refresh_token','authorization','cookie','secret'];
-- and take a backup / restore point. It is idempotent (a second run changes nothing).
-- Raw typed e-mails may also exist in backups, logs and Sentry; this does not
-- reach those.

BEGIN;

UPDATE public.audit_logs
SET payload = (
  CASE WHEN payload ? 'reason' THEN payload
       ELSE payload || jsonb_build_object('reason',
         CASE
           WHEN lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%invalid login%'
             OR lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%invalid credentials%' THEN 'invalid_credentials'
           WHEN lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%too many%'
             OR lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%rate limit%' THEN 'rate_limited'
           WHEN lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%banned%' THEN 'user_banned'
           WHEN lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%timed out%'
             OR lower(COALESCE(payload->>'error', payload->>'error_message', '')) LIKE '%timeout%' THEN 'timeout'
           WHEN lower(COALESCE(payload->>'error', payload->>'error_message', '')) ~ '(fetch failed|network|offline|econn|enotfound)' THEN 'network'
           ELSE 'other'
         END)
  END
) - ARRAY['email', 'password', 'error', 'error_message', 'token', 'access_token',
          'refresh_token', 'authorization', 'cookie', 'secret']
WHERE entity_type = 'security'
  AND payload ?| ARRAY['email', 'password', 'error', 'error_message', 'token', 'access_token',
                       'refresh_token', 'authorization', 'cookie', 'secret'];

COMMIT;
