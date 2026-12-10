-- 20261204100000_revoke_maintain_from_client_roles.sql
--
-- Least privilege: PostgreSQL 17 added the MAINTAIN table privilege (VACUUM, ANALYZE,
-- CLUSTER, REFRESH MATERIALIZED VIEW, REINDEX and LOCK TABLE in any mode). Supabase's
-- default privileges on a PostgreSQL 17 project grant it, together with everything
-- else, to anon, authenticated and service_role on every table, and the earlier
-- privilege migrations (20261126120000 and the older per-table revokes) name their
-- privileges explicitly and pre-date it, so anon and authenticated still hold MAINTAIN
-- on most public tables (29 and 33 tables on the Phase 6 reference database).
--
-- EXPOSURE, stated honestly. PostgREST and pg_graphql cannot issue any of those
-- commands, so this is NOT reachable through the Data API. It matters only for a direct
-- database session that has SET ROLE anon / authenticated, where LOCK TABLE ... ACCESS
-- EXCLUSIVE on products / sales / stock_movements would block every writer. A client
-- role has no business holding it: severity low, correction cheap.
--
-- WHAT THIS DOES. Revokes MAINTAIN from anon and authenticated on every ordinary table
-- (r), partitioned table (p) and materialized view (m) in schema public.
--   * service_role, postgres and every other role keep what they have (the jobs that
--     refresh mv_sales_daily and the maintenance done by the owner are unaffected).
--   * No other privilege (SELECT, INSERT, UPDATE, DELETE, ...) is touched.
--
-- VERSION GATE. MAINTAIN does not exist before PostgreSQL 17, and naming it there is a
-- syntax error. The REVOKE therefore runs through EXECUTE, only when
-- server_version_num >= 170000; on an older server the migration does nothing (it
-- reports so). It is idempotent. It is one DO statement, so it is atomic and needs no
-- BEGIN / COMMIT.
--
-- Recovery: forward-fix only (GRANT MAINTAIN ON <table> TO <role>); nothing depends on it.
-- Future tables: see supabase/proposals/20261126141000_default_table_privileges.sql,
-- which carries the matching default-privilege change (a proposal, not applied).

DO $$
DECLARE
  v_rel   record;
  v_count integer := 0;
BEGIN
  IF current_setting('server_version_num')::integer < 170000 THEN
    RAISE NOTICE 'PostgreSQL % has no MAINTAIN privilege: nothing to revoke', current_setting('server_version');
    RETURN;
  END IF;

  FOR v_rel IN
    SELECT c.oid::regclass AS rel
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p', 'm')
  LOOP
    EXECUTE format('REVOKE MAINTAIN ON TABLE %s FROM anon, authenticated', v_rel.rel);
    v_count := v_count + 1;
  END LOOP;

  RAISE NOTICE 'MAINTAIN revoked from anon and authenticated on % relation(s)', v_count;
END $$;
