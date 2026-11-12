-- ==============================================================================
-- 20261112150000_scope_staff_removal.sql
--
-- SECURITY FIX: shop owners must only be able to remove a staff member from
-- their OWN shop. They must never affect the member's global account, other
-- shop memberships, co-owners, or platform administrators.
--
-- Context
--   * The owner-facing API routes that reset a member's global Auth password or
--     deleted their global Auth account are retired in application code. Owners
--     now remove members through public.remove_staff_member() only.
--   * remove_staff_member (006_staff_and_fixes.sql:247) deleted ANY member row,
--     including a co-owner, and is callable directly through PostgREST.
--   * set_member_role (012_lockdown_profile_role.sql:57) let an owner demote a
--     co-owner to staff, which would then bypass any "cannot remove owners" rule.
--
-- 1. remove_staff_member(p_shop_id, p_user_id)  [same signature, RETURNS void]
--    One function call = one transaction. Checks, in order:
--      a. caller is authenticated                                   42501
--      b. caller is an owner of p_shop_id (row locked FOR SHARE)    42501
--      c. caller is not removing themselves                          22023
--      d. target is a member of p_shop_id (row locked FOR UPDATE)    P0002
--      e. target is not an owner of p_shop_id                        42501
--      f. target is not a platform admin (profiles.is_admin)         42501
--    Then, atomically:
--      g. DELETE the single (p_shop_id, p_user_id) shop_members row. The
--         existing trigger on_member_modified (022_audit_and_monitoring.sql)
--         writes the authoritative MEMBER_REMOVED audit row with
--         user_id = auth.uid() (the real actor) in this same transaction.
--      h. If, and only if, the target's profiles.shop_id is p_shop_id, point it
--         at their earliest remaining membership in a non-deleted shop, or NULL.
--         A profile whose active shop is any other shop is never touched.
--    Never touched: auth.users, other memberships, subscriptions, payments,
--    categories, invitations, sync_queue, sales and all other history.
--
-- 2. set_member_role(p_shop_id, p_user_id, p_new_role)  [same signature]
--    Unchanged behaviour, plus: an existing owner cannot be demoted by another
--    owner (42501). Promoting staff to owner still works. Co-owner demotion is
--    now a platform-admin / service-role operation only.
--
-- Lock order (both functions): caller membership -> target membership -> profile.
--
-- Data: no rows are modified by this migration. Forward-fix only; the prior
-- definitions are in 006_staff_and_fixes.sql and 012_lockdown_profile_role.sql.
-- ==============================================================================

BEGIN;

-- ─── 1. remove_staff_member ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.remove_staff_member(
  p_shop_id uuid,
  p_user_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller      uuid := auth.uid();
  v_target_role text;
  v_is_admin    boolean;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_shop_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'A shop and a member are required' USING ERRCODE = '22023';
  END IF;

  -- b. Caller must own this shop. FOR SHARE: the caller cannot be demoted or
  --    removed while this removal is in progress.
  PERFORM 1
     FROM public.shop_members
    WHERE shop_id = p_shop_id
      AND user_id = v_caller
      AND role = 'owner'
      FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only shop owners can remove members' USING ERRCODE = '42501';
  END IF;

  -- c. No self-removal.
  IF p_user_id = v_caller THEN
    RAISE EXCEPTION 'You cannot remove yourself from the shop' USING ERRCODE = '22023';
  END IF;

  -- d. Target must be a member of THIS shop. FOR UPDATE serializes against a
  --    concurrent set_member_role on the same row.
  SELECT role::text INTO v_target_role
    FROM public.shop_members
   WHERE shop_id = p_shop_id
     AND user_id = p_user_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This user is not a member of this shop' USING ERRCODE = 'P0002';
  END IF;

  -- e. Owners / co-owners cannot be removed by other owners.
  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Shop owners cannot be removed' USING ERRCODE = '42501';
  END IF;

  -- f. Platform administrators cannot be affected by shop owners.
  SELECT COALESCE(is_admin, false) INTO v_is_admin
    FROM public.profiles
   WHERE id = p_user_id
     FOR UPDATE;
  IF COALESCE(v_is_admin, false) THEN
    RAISE EXCEPTION 'Platform administrators cannot be removed by shop owners' USING ERRCODE = '42501';
  END IF;

  -- g. Remove this one membership (audit row written by on_member_modified).
  DELETE FROM public.shop_members
   WHERE shop_id = p_shop_id
     AND user_id = p_user_id;

  -- h. Repoint the active shop only if it is the shop just left.
  UPDATE public.profiles p
     SET shop_id = (
           SELECT sm.shop_id
             FROM public.shop_members sm
             JOIN public.shops s ON s.id = sm.shop_id
            WHERE sm.user_id = p_user_id
              AND s.deleted_at IS NULL
            ORDER BY sm.created_at, sm.shop_id
            LIMIT 1
         )
   WHERE p.id = p_user_id
     AND p.shop_id = p_shop_id;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_staff_member(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_staff_member(uuid, uuid) TO authenticated, service_role;

-- ─── 2. set_member_role: owners cannot demote other owners ───────────────────
CREATE OR REPLACE FUNCTION public.set_member_role(
  p_shop_id uuid,
  p_user_id uuid,
  p_new_role public.user_role
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_role public.user_role;
  v_target_role public.user_role;
BEGIN
  -- Caller must be an owner of this shop
  SELECT role INTO v_caller_role
    FROM public.shop_members
   WHERE shop_id = p_shop_id AND user_id = auth.uid();

  IF v_caller_role IS NULL OR v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Only shop owners can change member roles'
      USING ERRCODE = '42501';
  END IF;

  -- Cannot change your own role
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot change your own role'
      USING ERRCODE = '42501';
  END IF;

  -- Existing owners cannot be demoted by another owner
  SELECT role INTO v_target_role
    FROM public.shop_members
   WHERE shop_id = p_shop_id AND user_id = p_user_id
     FOR UPDATE;

  IF v_target_role = 'owner' AND p_new_role <> 'owner' THEN
    RAISE EXCEPTION 'Owners cannot be demoted by other owners'
      USING ERRCODE = '42501';
  END IF;

  -- Update shop_members
  UPDATE public.shop_members
     SET role = p_new_role
   WHERE shop_id = p_shop_id AND user_id = p_user_id;

  -- Sync profiles.role only if this shop is the user's active shop
  UPDATE public.profiles
     SET role = p_new_role
   WHERE id = p_user_id AND shop_id = p_shop_id;
END;
$$;

REVOKE ALL ON FUNCTION public.set_member_role(uuid, uuid, public.user_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_member_role(uuid, uuid, public.user_role) TO authenticated, service_role;

COMMIT;
