-- PROPOSAL (NOT a migration; lives outside supabase/migrations on purpose).
-- 20261126141000_default_table_privileges.sql   (phase 5 / review F6)
--
-- Stop NEW tables, views and sequences in schema public from being born writable by
-- anon, and from being born directly writable by authenticated.
--
-- BACKGROUND (phase 3). Supabase's default privileges grant ALL on every new public
-- table to anon, authenticated and service_role. The application's rule is "protected
-- data is written only through RPCs"; phase 3 revoked the excess on the EXISTING
-- tables (20261126120000) and found anon holding INSERT/UPDATE/DELETE/TRUNCATE on
-- every table, relying on RLS alone. Every table created from now on would repeat
-- that, and a table whose author forgot ENABLE ROW LEVEL SECURITY would be writable
-- by anyone holding the public anon key. (tests/db/defaultFunctionPrivileges.db.test.ts
-- shows a new table giving anon INSERT, DELETE and TRUNCATE today.)
--
-- Like the function proposal this is per creating role: every statement says FOR ROLE
-- postgres and the file refuses to run under any other role. Tables created by
-- supabase_admin keep their own defaults.
--
-- WHAT THIS DOES (tables / views / sequences role postgres creates from now on, in
-- schema public):
--   * anon: no INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER on tables
--     (SELECT stays: RLS answers, as today); no access to sequences;
--   * authenticated: no TRUNCATE / REFERENCES / TRIGGER (not subject to RLS);
--   * DECISION POINT: authenticated also loses INSERT / UPDATE / DELETE by default.
--     This matches the RPC-only architecture (a new table is not directly writable
--     until a migration grants exactly what the app needs, with a policy to match).
--     Without these two lines the default stays "authenticated may write, RLS
--     decides", which is how every table behaved before phase 3. Delete them if you
--     prefer the old convention;
--   * service_role: ALL, stated explicitly;
--   * anon and authenticated: no MAINTAIN (PostgreSQL 17 only, version-gated; see the
--     block at the end and migration 20261204100000_revoke_maintain_from_client_roles).
--
-- WHAT IT DOES NOT TOUCH. Existing tables keep what phase 3 left them. A future
-- migration that wants direct client writes must add an explicit
--   GRANT INSERT, UPDATE ON public.<table> TO authenticated;   plus its RLS policy.
--
-- ROLLBACK: ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
--             GRANT ALL ON TABLES TO anon, authenticated;  (and the same for SEQUENCES)
--
-- Not applied anywhere. To adopt: review, move into supabase/migrations, run the
-- read-only checks (docs/production-verification-phase4.md section 7) first.

BEGIN;

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Default privileges are per creating role: run this as role postgres (current_user = %)', current_user;
  END IF;
END $$;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM anon;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM authenticated;

-- DECISION POINT (see header): RPC-only by default.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE INSERT, UPDATE, DELETE ON TABLES FROM authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON SEQUENCES TO service_role;

-- PostgreSQL 17 MAINTAIN (VACUUM / ANALYZE / CLUSTER / REFRESH MATERIALIZED VIEW /
-- REINDEX / LOCK TABLE). Supabase's default privileges grant it to anon and
-- authenticated on every new table, and the revokes above do not name it. It is not
-- reachable through the Data API, but a client role should not hold it. This is the
-- default-privilege twin of the migration 20261204100000_revoke_maintain_from_client_roles
-- (which fixed the tables that exist today). service_role keeps it. The keyword does not
-- exist before PostgreSQL 17, so it runs through EXECUTE behind a version gate: on an
-- older server this block does nothing.
DO $$
BEGIN
  IF current_setting('server_version_num')::integer >= 170000 THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE MAINTAIN ON TABLES FROM anon, authenticated';
  END IF;
END $$;

COMMIT;
