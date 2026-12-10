-- ==============================================================================
-- TEST-ONLY. Loaded into a throwaway in-memory PGlite instance by
-- tests/db/fullChain.ts BEFORE the real migration chain (001 ... latest).
-- NEVER APPLY TO ANY REAL DATABASE.
--
-- The complete migration history needs the Supabase-managed pieces below:
-- API roles, the auth schema (users, uid(), role(), jwt(), email()), the
-- extensions / storage / cron schemas, and Supabase's DEFAULT PRIVILEGES (every
-- new function / table in public is granted to anon, authenticated and
-- service_role). The default privileges are what make "REVOKE ... FROM PUBLIC"
-- insufficient on the real platform, so they must be modelled for a grants test
-- to mean anything.
--
-- pg_cron is stubbed (schedule/unschedule are no-ops): the chain only registers
-- jobs, it never needs them to run.
-- ==============================================================================

CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE authenticator NOLOGIN;
CREATE ROLE supabase_admin NOLOGIN;

CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE SCHEMA storage;
CREATE SCHEMA cron;

CREATE TABLE auth.users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              text,
  raw_user_meta_data jsonb,
  raw_app_meta_data  jsonb,
  created_at         timestamptz DEFAULT now(),
  encrypted_password text,
  email_confirmed_at timestamptz,
  last_sign_in_at    timestamptz,
  banned_until       timestamptz
);

CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), current_user) $$;
-- Like Supabase: the verified JWT claims, as set by the API gateway per request.
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT (SELECT email FROM auth.users WHERE id = auth.uid()) $$;

GRANT USAGE ON SCHEMA auth, extensions, public TO anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

CREATE FUNCTION cron.schedule(a text, b text, c text) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION cron.schedule(a text, b text) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION cron.unschedule(a text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE TABLE cron.job (jobid bigint, jobname text, schedule text, command text);
