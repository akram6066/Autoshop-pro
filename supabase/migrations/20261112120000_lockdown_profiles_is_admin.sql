-- ==============================================================================
-- 20261112120000_lockdown_profiles_is_admin.sql
--
-- CRITICAL SECURITY FIX: authenticated users could set their own
-- profiles.is_admin = true and gain platform-admin access.
--
-- Root cause
--   * 002_rls.sql:76-78  policy "users can update own profile" (id = auth.uid()),
--     no column restriction.
--   * Supabase default privileges grant table-level ALL on public tables to
--     anon / authenticated.
--   * 012_lockdown_profile_role.sql:47-51 only ran column-level
--     `revoke update (role)` / `grant update (full_name, shop_id)`. A column-level
--     REVOKE does not remove a table-level grant, so every column stayed
--     updatable. 012's trigger only guards `role`.
--   * 044_admin.sql:5 added is_admin with no guard.
--   Effect: requireAdmin() (src/lib/admin/require-admin.ts) and the
--   v_caller_is_admin bypass in manage_product / bulk_delete_products accepted
--   a self-promoted user.
--
-- Fix
--   1. Remove every UPDATE privilege on public.profiles (table level AND each
--      column) from PUBLIC, anon and authenticated.
--
--      PostgreSQL facts that make a plain
--        REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated
--      insufficient (verified in tests/db/profilesLockdownPrivileges.db.test.ts):
--        * it removes the column-level UPDATE privileges granted by the SAME
--          grantor (the owner), but
--        * it does NOT remove what PUBLIC holds (a role's effective privilege is
--          the union of its own grants, PUBLIC's and its role memberships),
--        * it does NOT remove privileges another grantor (a role that held GRANT
--          OPTION) granted: REVOKE only removes what the revoking role granted,
--        * it does NOT remove privileges inherited through role membership.
--      So this migration also revokes from PUBLIC, revokes every column
--      explicitly, repeats the revoke as each foreign grantor it is allowed to
--      become (SET LOCAL ROLE; skipped silently when it is not permitted), and
--      then ASSERTS the end state (step 4).
--   2. Re-grant UPDATE to authenticated on full_name only, the one column the
--      client edits (ProfileForm, settings/account). shop_id is no longer
--      client-writable; shop switching goes through switch_active_shop().
--      Columns added to profiles in future are NOT updatable by default.
--   3. Defense in depth: BEFORE INSERT OR UPDATE trigger that rejects any
--      is_admin change (or an INSERT with is_admin = true) when the caller is
--      anon / authenticated, even if a future migration re-grants the column.
--      The function is deliberately NOT SECURITY DEFINER, so current_user is the
--      real caller:
--        - PostgREST requests        -> authenticated / anon   (blocked)
--        - service_role (admin panel, create-staff)            (allowed)
--        - SECURITY DEFINER RPCs (owner role) and migrations   (allowed)
--      No existing SECURITY DEFINER function writes is_admin.
--   4. Fail closed: the transaction aborts, changing NOTHING, if after steps 1-3
--      anon or authenticated can still update any column other than
--      authenticated.full_name (a privilege that cannot be removed by this
--      role: e.g. inherited through a role membership, or granted by a
--      grantor this role cannot become). The error names each surviving
--      role.column; resolve it (as the grantor / owner) and re-run.
--
-- Data: no rows are read or modified. Existing is_admin values are unchanged;
-- review them separately (see the audit report query).
--
-- Rollback: forward-fix only. Reverting means re-running
--   GRANT UPDATE ON public.profiles TO authenticated;
--   DROP TRIGGER trg_profiles_block_is_admin_change ON public.profiles;
-- which restores the vulnerability. Do not roll back without a replacement.
-- ==============================================================================

BEGIN;

-- ─── 0. Precondition: profiles.is_admin must exist ───────────────────────────
-- The guard trigger below reads NEW.is_admin / OLD.is_admin. Without the column
-- every INSERT/UPDATE on profiles (including signup) would fail, so abort here.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name   = 'profiles'
       AND column_name  = 'is_admin'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: public.profiles.is_admin does not exist (apply 044_admin.sql first)';
  END IF;
END $$;

-- ─── 1. Every UPDATE privilege removed (table, PUBLIC, every column, foreign grantors) ──
-- 1a. Table level, including PUBLIC (this also drops the column privileges the
--     revoking role itself granted).
REVOKE UPDATE ON TABLE public.profiles FROM PUBLIC, anon, authenticated;

-- 1b. Every existing column, explicitly (the sensitive ones: is_admin, role,
--     shop_id, and any column added since).
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT attname
      FROM pg_attribute
     WHERE attrelid = 'public.profiles'::regclass
       AND attnum > 0
       AND NOT attisdropped
  LOOP
    EXECUTE format(
      'REVOKE UPDATE (%I) ON TABLE public.profiles FROM PUBLIC, anon, authenticated',
      c.attname);
  END LOOP;
END $$;

-- 1c. Privileges granted by ANOTHER grantor than the owner are not removed by
--     the statements above. Repeat the revoke as each such grantor, where this
--     role is allowed to become it. Where it is not, the error is swallowed
--     here and the assertion in step 4 reports what is left.
DO $$
DECLARE
  g record;
BEGIN
  FOR g IN
    SELECT DISTINCT pg_get_userbyid(x.grantor) AS grantor_name
      FROM (
        SELECT relacl AS acl FROM pg_class WHERE oid = 'public.profiles'::regclass
        UNION ALL
        SELECT attacl FROM pg_attribute
         WHERE attrelid = 'public.profiles'::regclass AND attnum > 0 AND NOT attisdropped
      ) a
     CROSS JOIN LATERAL aclexplode(a.acl) x
     WHERE a.acl IS NOT NULL
       AND x.privilege_type = 'UPDATE'
       AND (x.grantee = 0
            OR x.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')))
       AND x.grantor <> (SELECT relowner FROM pg_class WHERE oid = 'public.profiles'::regclass)
  LOOP
    BEGIN
      EXECUTE format('SET LOCAL ROLE %I', g.grantor_name);
      REVOKE UPDATE ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
      RESET ROLE;
    EXCEPTION WHEN OTHERS THEN
      RESET ROLE;
      RAISE NOTICE 'could not revoke profiles UPDATE as grantor %: %', g.grantor_name, SQLERRM;
    END;
  END LOOP;
END $$;

-- ─── 2. Explicit column allow-list for authenticated ─────────────────────────
GRANT UPDATE (full_name) ON TABLE public.profiles TO authenticated;

-- ─── 3. Guard trigger on is_admin ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.profiles_block_is_admin_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' AND COALESCE(NEW.is_admin, false) THEN
      RAISE EXCEPTION 'is_admin cannot be set by clients'
        USING ERRCODE = '42501';
    ELSIF TG_OP = 'UPDATE' AND NEW.is_admin IS DISTINCT FROM OLD.is_admin THEN
      RAISE EXCEPTION 'is_admin cannot be changed by clients'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.profiles_block_is_admin_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_profiles_block_is_admin_change ON public.profiles;
CREATE TRIGGER trg_profiles_block_is_admin_change
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.profiles_block_is_admin_change();

-- ─── 4. Fail closed: assert the end state ────────────────────────────────────
-- has_column_privilege() reports the EFFECTIVE privilege: table level, column
-- level, PUBLIC and inherited role memberships. Anything but
-- authenticated.full_name aborts the whole transaction.
DO $$
DECLARE
  c       record;
  r       text;
  problems text := '';
BEGIN
  FOR c IN
    SELECT attname
      FROM pg_attribute
     WHERE attrelid = 'public.profiles'::regclass
       AND attnum > 0
       AND NOT attisdropped
     ORDER BY attnum
  LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF r = 'authenticated' AND c.attname = 'full_name' THEN
        CONTINUE;
      END IF;
      IF has_column_privilege(r, 'public.profiles', c.attname, 'UPDATE') THEN
        problems := problems || ' ' || r || '.' || c.attname;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT has_column_privilege('authenticated', 'public.profiles', 'full_name', 'UPDATE') THEN
    problems := problems || ' authenticated.full_name(MISSING)';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'profiles lockdown incomplete: effective UPDATE privilege still wrong for:%. Inspect with the aclexplode / pg_auth_members queries; revoke as the grantor or owner and re-run.', problems
      USING ERRCODE = '42501';
  END IF;
END $$;

COMMIT;
