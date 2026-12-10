-- =============================================================================
-- 20261209100000_admin_rbac_and_audit.sql
--
-- 1. platform_admins: role-based access for the super-admin area (replaces the single
--    profiles.is_admin flag as the AUTHORITY; is_admin stays as a mirror because other
--    code reads it). Roles: super_admin, support_admin, billing_admin, technical_admin.
-- 2. admin_audit_log: append-only record of sensitive admin actions. No foreign keys, so a
--    record survives the permanent deletion of the user or business it is about.
--
-- Clients (anon/authenticated) get NO access to either table; only the server's
-- service role reads and writes them. Rollback: DROP both tables and the functions below
-- (profiles.is_admin is untouched and still correct).
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- platform_admins
-- ---------------------------------------------------------------------------
CREATE TABLE public.platform_admins (
  user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role       text NOT NULL
             CHECK (role IN ('super_admin', 'support_admin', 'billing_admin', 'technical_admin')),
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_admins FROM PUBLIC, anon, authenticated;

-- Every existing admin keeps full access.
INSERT INTO public.platform_admins (user_id, role)
SELECT id, 'super_admin' FROM public.profiles WHERE is_admin = true
ON CONFLICT (user_id) DO NOTHING;

-- profiles.is_admin now means exactly "Super Admin". Several tenant functions (manage_product,
-- bulk_delete_products, the variant functions, remove_staff_member, ...) grant is_admin callers
-- a bypass across every shop; only a Super Admin may hold that. Support, billing and technical
-- admins reach their admin pages through platform_admins and get NO tenant-wide bypass.
CREATE OR REPLACE FUNCTION public.platform_admins_sync_flag()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.profiles SET is_admin = false WHERE id = OLD.user_id;
    RETURN OLD;
  END IF;
  UPDATE public.profiles SET is_admin = (NEW.role = 'super_admin') WHERE id = NEW.user_id;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_platform_admins_sync_flag
  BEFORE INSERT OR UPDATE OR DELETE ON public.platform_admins
  FOR EACH ROW EXECUTE FUNCTION public.platform_admins_sync_flag();

-- The platform must always keep at least one super_admin.
CREATE OR REPLACE FUNCTION public.platform_admins_keep_a_super_admin()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF OLD.role = 'super_admin'
     AND (TG_OP = 'DELETE' OR NEW.role <> 'super_admin')
     AND NOT EXISTS (
       SELECT 1 FROM public.platform_admins
        WHERE role = 'super_admin' AND user_id <> OLD.user_id
     ) THEN
    RAISE EXCEPTION 'cannot remove the last super_admin'
      USING ERRCODE = '23514';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER trg_platform_admins_keep_a_super_admin
  BEFORE UPDATE OR DELETE ON public.platform_admins
  FOR EACH ROW EXECUTE FUNCTION public.platform_admins_keep_a_super_admin();

-- ---------------------------------------------------------------------------
-- admin_audit_log (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE public.admin_audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id    uuid,
  admin_role  text,
  action      text NOT NULL,
  target_type text,
  target_id   text,
  before_value jsonb,
  after_value  jsonb,
  reason      text,
  severity    text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
  ip_address  text,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_admin_audit_created   ON public.admin_audit_log (created_at DESC);
CREATE INDEX idx_admin_audit_admin     ON public.admin_audit_log (admin_id, created_at DESC);
CREATE INDEX idx_admin_audit_target    ON public.admin_audit_log (target_type, target_id, created_at DESC);
CREATE INDEX idx_admin_audit_action    ON public.admin_audit_log (action, created_at DESC);

ALTER TABLE public.admin_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_audit_log FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_audit_log_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_log is append-only' USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER trg_admin_audit_no_update_delete
  BEFORE UPDATE OR DELETE ON public.admin_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.admin_audit_log_immutable();

CREATE TRIGGER trg_admin_audit_no_truncate
  BEFORE TRUNCATE ON public.admin_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.admin_audit_log_immutable();

-- The admin RPCs (admin_list_users, admin_list_shops, ...) assert the caller through this helper;
-- it now checks the role table (any platform role) instead of the is_admin mirror.
CREATE OR REPLACE FUNCTION public._assert_platform_admin(p_admin_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF p_admin_id IS NULL THEN
    RAISE EXCEPTION 'Platform admin id is required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_admin_id) THEN
    RAISE EXCEPTION 'Forbidden: platform admin required' USING ERRCODE = '42501';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.platform_admins_sync_flag()          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.platform_admins_keep_a_super_admin() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_audit_log_immutable()          FROM PUBLIC, anon, authenticated;

COMMIT;
