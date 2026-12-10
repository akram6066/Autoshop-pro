-- 20261126125000_reconcile_get_shop_team_drift.sql
--
-- Production drift: public.get_shop_team(uuid) on the production database is NOT the definition
-- this repository created in 006. Someone replaced it outside the repo with a version that
--   * returns (user_id, full_name, role, joined_at)   [006: (user_id, role, full_name)]
--   * has NO membership check, so any signed-in user can read any shop's team list.
-- 20261126130000 (the real fix) refuses to touch a definition it does not recognise, so on
-- production it aborted ("get_shop_team is not a known definition"). CREATE OR REPLACE also cannot
-- change a function's result columns.
--
-- WHAT THIS DOES (only when it finds an unrecognised definition)
--   Drops that function and recreates the repository's original 006 body, with the grants
--   20261126110000 gave it (authenticated + service_role, nothing for PUBLIC/anon) and the pinned
--   search_path. 20261126130000 then runs unchanged and installs the final guarded version.
--
-- WHAT THIS DOES NOT DO
--   * On a database that followed the repository chain (006 body, or already fixed) it changes
--     NOTHING: the function is left exactly as it is.
--   * No table or row is touched.
--
-- EFFECT ON PRODUCTION
--   Team keeps working. The result gains a membership guard (non-members get 'Not a member of
--   this shop') and loses the unused joined_at column. The app reads columns by name and never
--   displays joined_at (TeamSection), so nothing the user sees changes.
--
-- Rollback (manual): restore the old definition from the pre-rollout dump (schema.sql).

BEGIN;

DO $$
DECLARE
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.get_shop_team(uuid)');

  IF v_src IS NULL THEN
    RAISE NOTICE 'get_shop_team does not exist: nothing to reconcile';
    RETURN;
  END IF;

  -- Known repository definitions: leave alone.
  IF position('WHERE shop_id = p_shop_id AND user_id = auth.uid()' IN v_src) > 0
     OR position('[team-qualified]' IN v_src) > 0 THEN
    RAISE NOTICE 'get_shop_team already matches the repository chain: nothing to reconcile';
    RETURN;
  END IF;

  RAISE NOTICE 'get_shop_team differs from the repository (production drift): restoring the 006 definition';

  DROP FUNCTION public.get_shop_team(uuid);

  CREATE FUNCTION public.get_shop_team(p_shop_id uuid)
  RETURNS TABLE (user_id uuid, role text, full_name text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $fn$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM public.shop_members
      WHERE shop_id = p_shop_id AND user_id = auth.uid()
    ) THEN
      RAISE EXCEPTION 'Not a member of this shop';
    END IF;

    RETURN QUERY
    SELECT sm.user_id, sm.role::text, p.full_name
    FROM public.shop_members sm
    JOIN public.profiles p ON p.id = sm.user_id
    WHERE sm.shop_id = p_shop_id
    ORDER BY sm.role DESC, p.full_name;
  END;
  $fn$;

  REVOKE EXECUTE ON FUNCTION public.get_shop_team(uuid) FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.get_shop_team(uuid) TO authenticated, service_role;
END $$;

COMMIT;
