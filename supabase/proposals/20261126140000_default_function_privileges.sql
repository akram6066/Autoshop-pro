-- PROPOSAL (NOT a migration; lives outside supabase/migrations on purpose).
-- 20261126140000_default_function_privileges.sql   (revision 2, phase 5 / review F6)
--
-- Stop NEW functions in schema public from being executable by PUBLIC / anon,
-- WITHOUT depending on pre-existing defaults and WITHOUT changing other schemas.
--
-- BACKGROUND. Two mechanisms make a function created by a migration callable
-- through the Data API by an anonymous caller:
--   1. PostgreSQL's built-in default: EXECUTE is granted to PUBLIC on every new
--      function (it is acldefault('f'), there is no pg_default_acl row for it).
--   2. Supabase's default privileges for the role that runs migrations:
--         ALTER DEFAULT PRIVILEGES [FOR ROLE postgres] IN SCHEMA public
--           GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
-- "REVOKE ... FROM PUBLIC" on one function therefore never removed the explicit
-- anon grant (phase 2 found four anonymous-callable job functions this way).
--
-- DEFAULT PRIVILEGES BELONG TO THE ROLE THAT CREATES THE OBJECT. They apply only to
-- objects created by that role, from now on. So every statement below says
-- FOR ROLE postgres and the file REFUSES TO RUN under any other role (a guard, not
-- a hope): the Supabase CLI (`db push`), the dashboard SQL editor and the pooler's
-- `postgres.<ref>` user all connect as role postgres, which owns the objects in
-- public. That is the expected migration execution role; it is UNVERIFIED for this
-- project: check `SELECT current_user` in the SQL editor and pg_default_acl
-- (docs/production-verification-phase4.md section 7) before adopting. Functions
-- created by supabase_admin (dashboard internals, extensions it installs) keep
-- their own defaults; changing those needs membership the SQL-editor role lacks.
--
-- WHAT THIS DOES (functions that role postgres creates from now on):
--   1. removes the built-in PUBLIC execute. This is necessarily the GLOBAL form
--      (an IN SCHEMA revoke cannot remove the built-in default), so it would also
--      affect other schemas ...
--   2. ... which step 3 therefore puts back: in EVERY OTHER schema that exists
--      today, the old default (EXECUTE to PUBLIC) is restored explicitly. Net effect:
--      only schema public changes.
--   3. schema public: anon is removed; authenticated and service_role are granted
--      EXPLICITLY (they are no longer assumed to come from a default that this
--      project may or may not have).
--
-- WHAT IT DOES NOT TOUCH. Existing functions keep their ACLs (defaults apply at
-- CREATE only; CREATE OR REPLACE keeps the old ACL). Today's anon-callable
-- functions (log_security_event, check_is_owner_by_email, the RLS helpers auth_role
-- / auth_shop_id / auth_shop_ids / auth_role_in_shop / is_shop_owner /
-- is_shopmate_of_owner, nairobi_month_start, level_sync_suspended) and the trigger
-- functions are unchanged. Trigger functions need no EXECUTE for the writer
-- (checked only at CREATE TRIGGER).
--
-- RISKS TO REVIEW BEFORE ADOPTING
--   * A NEW helper used inside an RLS policy that applies to anon must be granted
--     to anon explicitly, or an anonymous SELECT on that table errors with
--     "permission denied for function" instead of returning no rows
--     (tests/db/defaultFunctionPrivileges.db.test.ts shows both outcomes).
--   * A schema CREATED LATER by role postgres starts without PUBLIC execute on its
--     functions: grant it when the schema is created
--     (ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA s GRANT EXECUTE ON
--     FUNCTIONS TO PUBLIC), or grant per function.
--   * Every future migration that creates an anon-callable function must say
--     GRANT ... TO anon (add to the review checklist).
--   * Tables are a SEPARATE proposal: 20261126141000_default_table_privileges.sql.
--
-- ROLLBACK:
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon;
--   (the per-schema PUBLIC grants from step 2 may stay; they equal the old default)
--
-- Not applied anywhere. To adopt: review, move into supabase/migrations with a
-- current timestamp, run the read-only checks first.

BEGIN;

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Default privileges are per creating role: run this as role postgres (current_user = %)', current_user;
  END IF;
END $$;

-- 1. no built-in PUBLIC execute on new functions created by postgres (global form).
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 2. keep the old behaviour in every other schema, so only schema public changes.
DO $$
DECLARE
  v_schema text;
BEGIN
  FOR v_schema IN
    SELECT nspname FROM pg_namespace
     WHERE nspname <> 'public' AND nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
  LOOP
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA %I GRANT EXECUTE ON FUNCTIONS TO PUBLIC', v_schema);
  END LOOP;
END $$;

-- 3. schema public: no anon; authenticated and service_role stated explicitly.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;

COMMIT;
