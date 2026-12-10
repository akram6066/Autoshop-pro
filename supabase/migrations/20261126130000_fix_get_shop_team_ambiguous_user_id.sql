-- 20261126130000_fix_get_shop_team_ambiguous_user_id.sql
--
-- get_shop_team(uuid) failed for EVERY caller with
--   ERROR 42702: column reference "user_id" is ambiguous
-- because the function is declared RETURNS TABLE (user_id uuid, role text,
-- full_name text): the OUT column "user_id" is also a plpgsql variable, and the
-- membership guard
--     SELECT 1 FROM public.shop_members WHERE shop_id = p_shop_id AND user_id = auth.uid()
-- names "user_id" unqualified, so it is ambiguous between that variable and the
-- shop_members column (plpgsql.variable_conflict = error, the default). The guard
-- runs first, so the function never reached its RETURN QUERY. (Definition: 006.)
-- The Team section of Settings (src/hooks/useTeam.ts -> TeamSection) therefore
-- could not load.
--
-- FIX: alias the table and qualify every column. Nothing else changes:
--   * same signature and the same result shape (user_id uuid, role text, full_name text)
--     that useTeam / TeamMember consume;
--   * same rule: only a MEMBER of the shop may read its team; anyone else
--     (non-member, outsider, platform admin without membership, anonymous) gets
--     'Not a member of this shop';
--   * same inner join to profiles and the same ordering;
--   * SECURITY DEFINER with search_path = public, pg_temp (CREATE OR REPLACE
--     resets SET options, so it is restated; 20261126110000 had pinned it);
--   * EXECUTE grants are not touched (CREATE OR REPLACE keeps the ACL:
--     authenticated + service_role after 20261126110000).
--
-- Refuses to run (changing nothing) if the function is missing or is not the
-- broken definition / this migration's own. Idempotent, atomic.

BEGIN;

DO $$
DECLARE
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.get_shop_team(uuid)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.get_shop_team(uuid) does not exist (nothing changed)';
  END IF;
  IF position('WHERE shop_id = p_shop_id AND user_id = auth.uid()' IN v_src) = 0
     AND position('[team-qualified]' IN v_src) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: get_shop_team is not a known definition (nothing changed)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_shop_team(p_shop_id uuid)
RETURNS TABLE (user_id uuid, role text, full_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- [team-qualified] every column is qualified: "user_id" is also an OUT column.
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members g
    WHERE g.shop_id = p_shop_id AND g.user_id = auth.uid()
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
$$;

COMMIT;
