-- =============================================================================
-- 20261209150000_audit_hardening.sql
--
-- 1. service_role keeps only INSERT and SELECT on admin_audit_log. The append-only triggers
--    were the single barrier against UPDATE / DELETE / TRUNCATE; the privileges are now
--    removed as well, so a bug or a leaked service key cannot rewrite history through the API.
--    (The table owner and database superusers can still alter it; that cannot be prevented
--    inside Postgres, so ship the table to an external log store for tamper-evidence.)
-- 2. Sign-in and denied-access events are written at most once per (admin, action, target):
--    - admin.login        target_id = the auth session's last_sign_in_at   -> one per sign-in
--    - admin.access_denied target_id = "<permission>@<YYYY-MM-DDTHH>"      -> one per hour
--    so an unauthenticated-by-role user hammering /admin cannot flood the append-only table.
--
-- Rollback: GRANT UPDATE, DELETE, TRUNCATE ON public.admin_audit_log TO service_role;
--           DROP INDEX public.uq_admin_audit_once;
-- =============================================================================

BEGIN;

REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.admin_audit_log FROM service_role;
REVOKE ALL ON public.admin_audit_log FROM PUBLIC, anon, authenticated;

CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_audit_once
  ON public.admin_audit_log (admin_id, action, target_id)
  WHERE action IN ('admin.login', 'admin.access_denied');

COMMIT;
