-- ==============================================================================
-- TEST-ONLY platform setup for the PostgreSQL 17 Docker harness.
-- Runs as supabase_admin, in a disposable container, BEFORE the migration chain.
-- NEVER APPLY TO ANY REAL DATABASE.
--
-- The supabase/postgres image provides the real Supabase roles (anon,
-- authenticated, service_role, authenticator, postgres, supabase_admin), default
-- privileges and auth.uid() / auth.role() / auth.email(). It does NOT contain the
-- parts a real project gets from the GoTrue service's own migrations. The only
-- one the repository's migration chain needs is auth.jwt()
-- (20260709081800_fix_shop_invites_policy.sql, 20261126133000_...): it is
-- recreated here with the standard definition.
--
-- pg_cron: production has it; several migrations branch on
-- `EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')`. Enabling it
-- makes the chain take the same branch as production. pg_net is left out: the one
-- migration branch that needs it (trial billing cron) is therefore NOT exercised
-- by this harness.
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;

GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;
