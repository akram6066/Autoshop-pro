-- 20261126120000_rls_and_table_access_hardening.sql
--
-- Database security phase 3: direct table / view access (RLS and grants).
--
-- CONFIRMED FINDINGS (each is proved on the full migration chain by
-- tests/db/rlsTableAccessPhase3.db.test.ts, which runs the exploit BEFORE this file):
--
--  F1  products_staff_view bypassed RLS. A plain view runs with its OWNER's
--      rights, not the caller's (migration 049 assumed the opposite: "views run
--      with the invoker's permissions in Supabase by default"; that is only true
--      with security_invoker). anon and authenticated held ALL privileges on it,
--      so (a) any signed-in user, and anon, read EVERY shop's products and
--      prices, and (b) the view is auto-updatable, so the same callers could
--      UPDATE / INSERT / DELETE products of any shop THROUGH it, skipping the
--      019 / 20261123120000 revokes on public.products and the price gate
--      (manage_product). Nothing in the application reads or writes the view.
--  F2  mv_sales_daily (materialized view: per-shop daily revenue and order
--      count) was readable by anon and authenticated. A materialized view has
--      no RLS, so every tenant's sales totals were exposed through
--      /rest/v1/mv_sales_daily. It is only meant to be read inside the
--      membership-checked SECURITY DEFINER function get_sales_summary.
--  F3  Direct-write policies that trust only "member of the source shop" /
--      "member of either shop" on the legacy transfers and transfer_items
--      tables: the DESTINATION shop's staff could UPDATE a transfer created by
--      another shop (status, shops, ...), and any member of a source shop could
--      write transfer rows directly. The application never touches these tables
--      directly (transfers go through RPCs), so direct writes are removed.
--  F4  Latent policies that authorize by the caller's identity only, not by
--      the shop: "authenticated users can join a shop as staff" on shop_members
--      (user_id = auth.uid() AND role = 'staff', with NO invite or shop check:
--      anyone could add themselves to ANY shop id as staff the moment the
--      INSERT grant exists) and "users can insert own profile" on profiles
--      (id = auth.uid() only: a signed-in user with no profile row could insert
--      one with role = 'owner' and an arbitrary shop_id). Both are blocked today
--      only because the table privilege is missing / the profile exists; the
--      legitimate paths are the accept_shop_invite RPC and the signup trigger.
--      The policies are dropped and the profiles INSERT grant is revoked.
--  F5  Privileges that RLS does not govern, or that no policy backs:
--      * anon held INSERT / UPDATE / DELETE on every public table, relying on
--        RLS alone to refuse a caller whose auth.uid() is NULL;
--      * anon and authenticated held TRUNCATE (not subject to RLS), REFERENCES
--        and TRIGGER on every public table;
--      * authenticated held write privileges that no policy permits (admin_logs,
--        app_settings, audit_logs, contact_inquiries, shop_invites,
--        system_health: all writes; po_items / purchase_orders / profiles:
--        DELETE; shop_notifications: INSERT). Harmless today (RLS denies them),
--        but one policy added later would silently enable a client write.
--      PostgREST does not expose TRUNCATE; a direct database connection would.
--
-- WHAT IS NOT CHANGED. Table SELECT policies, the owner/staff write policies on
-- rooms, categories, purchase_orders, po_items, shop_notifications (UPDATE),
-- sync_queue and the column-level UPDATE(full_name) on profiles keep working:
-- offline sync and the settings / setup / inventory screens write those
-- directly. anon keeps SELECT (RLS answers it; subscription_plans and
-- system_health are intentionally public). service_role is untouched.
-- FORCE ROW LEVEL SECURITY is deliberately NOT enabled: the SECURITY DEFINER
-- RPCs run as the table owner and rely on its RLS bypass.
--
-- PostgreSQL 15+ is required for security_invoker (production is 17.x); the
-- file refuses to run otherwise. It refuses (changing nothing) if a relation it
-- names is missing. Idempotent; atomic. Recovery: forward-fix (re-GRANT).

BEGIN;

-- ─── 0. Preconditions ─────────────────────────────────────────────────────────
DO $$
DECLARE
  v_rel text;
BEGIN
  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'Precondition failed: security_invoker views need PostgreSQL 15+ (nothing changed)';
  END IF;
  FOREACH v_rel IN ARRAY ARRAY[
    'public.products_staff_view', 'public.mv_sales_daily', 'public.transfers',
    'public.transfer_items', 'public.shop_members', 'public.profiles',
    'public.admin_logs', 'public.app_settings', 'public.audit_logs',
    'public.contact_inquiries', 'public.shop_invites', 'public.system_health',
    'public.po_items', 'public.purchase_orders', 'public.shop_notifications'
  ] LOOP
    IF to_regclass(v_rel) IS NULL THEN
      RAISE EXCEPTION 'Precondition failed: % does not exist (nothing changed)', v_rel;
    END IF;
  END LOOP;
END $$;

-- ─── F1. products_staff_view: invoker rights, read-only, signed-in only ───────
ALTER VIEW public.products_staff_view SET (security_invoker = true);
REVOKE ALL ON public.products_staff_view FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.products_staff_view TO authenticated;

-- ─── F2. mv_sales_daily: not readable by API roles ────────────────────────────
-- Read only inside get_sales_summary (SECURITY DEFINER, membership-checked) and
-- refreshed by refresh_sales_summary (SECURITY DEFINER). service_role is kept.
REVOKE ALL ON public.mv_sales_daily FROM PUBLIC, anon, authenticated;

-- ─── F5a/b. Privileges RLS does not govern, and anon writes ───────────────────
DO $$
DECLARE
  v_t record;
BEGIN
  FOR v_t IN
    SELECT c.oid::regclass AS rel
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON %s FROM anon', v_t.rel);
    EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON %s FROM authenticated', v_t.rel);
  END LOOP;
END $$;

-- ─── F5c. authenticated write privileges that no policy backs ─────────────────
REVOKE INSERT, UPDATE, DELETE ON
  public.admin_logs, public.app_settings, public.audit_logs,
  public.contact_inquiries, public.shop_invites, public.system_health
  FROM authenticated;
REVOKE UPDATE, DELETE ON public.po_items         FROM authenticated;
REVOKE DELETE         ON public.purchase_orders  FROM authenticated;
REVOKE INSERT         ON public.shop_notifications FROM authenticated;

-- ─── F3. transfers: RPC-only ──────────────────────────────────────────────────
REVOKE INSERT, UPDATE, DELETE ON public.transfers, public.transfer_items FROM authenticated;

-- ─── F4. identity-only policies and the profiles INSERT path ──────────────────
DROP POLICY IF EXISTS "authenticated users can join a shop as staff" ON public.shop_members;
DROP POLICY IF EXISTS "users can insert own profile" ON public.profiles;
REVOKE INSERT, DELETE ON public.profiles FROM authenticated;

COMMIT;
