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
--   1. Revoke table-level UPDATE on public.profiles from anon and authenticated.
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

-- ─── 1. Table-level UPDATE removed ────────────────────────────────────────────
REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;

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

COMMIT;
