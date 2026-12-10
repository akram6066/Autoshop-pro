-- 20261126133000_invitee_sees_only_unexpired_invites.sql
--
-- Phase 4 review F2: expired invitations must disappear for the invitee on the
-- SERVER, not through the device clock and not through a scheduled job.
--
-- BACKGROUND. accept_shop_invite refuses an expired invite but its RAISE rolls back
-- any attempt to mark the row 'expired', so rows stay status = 'pending' forever
-- unless a sweep runs (prune_old_data, which depends on a scheduler whose
-- production state is UNVERIFIED: pg_cron is optional and Vercel Cron needs a
-- deployed GET handler and CRON_SECRET). The Invites screen lists
--   shop_invites WHERE status = 'pending' AND email = <my e-mail>
-- so an expired invite kept showing with an Accept button that always fails.
-- A client-side filter on new Date() would depend on the phone's clock (this is an
-- offline-first PWA).
--
-- FIX. The invitee's SELECT policy now also requires expires_at > now():
--     "users can view own invites":  email = auth.jwt()->>'email'  AND  expires_at > now()
-- now() is the database clock. The query the app already sends is unchanged, so
-- the response contract (same rows shape, same columns, same embeds) is unchanged;
-- an expired invite simply is not returned. The frontend filter added in phase 4
-- (useInvites .or(...)) is removed.
--   * expires_at has been NOT NULL since migration 057 (default now()+7d; old rows
--     were backfilled to created_at+7d), so there are no NULL / "legacy" rows to
--     special-case: an old pending invite older than 7 days is expired and hidden.
--   * The shop OWNER policy ("owners can view shop invites") is untouched: owners
--     still see every invite of their shop, including expired ones.
--   * accept_shop_invite / reject_shop_invite are SECURITY DEFINER and not
--     affected by this policy; an expired invite is still refused by
--     accept_shop_invite itself.
--   * The prune_old_data sweep (20261126131000) stays as housekeeping so expired
--     rows eventually become status 'expired' and are deleted after 90 days; the
--     screen no longer depends on it.
--
-- Refuses to run (changing nothing) if the policy is not the expected one. Atomic,
-- idempotent (a re-run recognises its own definition).

BEGIN;

DO $$
DECLARE
  v_qual text;
BEGIN
  SELECT pg_get_expr(p.polqual, p.polrelid) INTO v_qual
    FROM pg_policy p
   WHERE p.polrelid = 'public.shop_invites'::regclass AND p.polname = 'users can view own invites';
  IF v_qual IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: policy "users can view own invites" on shop_invites does not exist (nothing changed)';
  END IF;
  IF position('jwt()' IN v_qual) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: policy "users can view own invites" is not the jwt-email definition (nothing changed): %', v_qual;
  END IF;
END $$;

DROP POLICY "users can view own invites" ON public.shop_invites;

CREATE POLICY "users can view own invites"
  ON public.shop_invites FOR SELECT
  USING (email = (auth.jwt() ->> 'email') AND expires_at > now());

COMMIT;
