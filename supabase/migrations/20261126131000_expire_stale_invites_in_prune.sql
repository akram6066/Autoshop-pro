-- 20261126131000_expire_stale_invites_in_prune.sql
--
-- Expired shop invitations stayed 'pending' forever.
--
-- accept_shop_invite(uuid) handles an expired invite like this (057):
--     IF v_invite.expires_at < now() THEN
--       UPDATE public.shop_invites SET status = 'expired' WHERE id = p_invite_id;
--       RAISE EXCEPTION 'This invite has expired. ...' USING ERRCODE = 'P0001';
--     END IF;
-- The RAISE aborts the whole call, which ROLLS BACK that UPDATE (proved in
-- tests/db/inviteExpiry.db.test.ts): the row is still 'pending' afterwards. So an
-- invite that was never accepted was never marked expired, and
--   * useInvites() (src/hooks/useTeam.ts) lists every row with status = 'pending'
--     for the signed-in e-mail, so the invitee sees a dead invite with an Accept
--     button that fails every time;
--   * prune_old_data() only deletes status IN ('expired','rejected'), so those rows
--     were never pruned either.
-- accept_shop_invite is NOT changed: the expiry is still enforced there (an
-- expired invite can never be accepted) and its error contract (P0001, same
-- message) is what the Invites screen relies on. The error cannot also persist
-- the status in the same transaction, so the status is brought up to date by the
-- existing weekly retention job instead:
--   prune_old_data() now first marks every pending invite whose expires_at has
--   passed as 'expired' (so the existing 90-day rule can then remove it), and
--   reports the count under a new key "invites_expired". The existing keys are
--   unchanged.
-- This is HOUSEKEEPING only. What the invitee sees does not depend on it (nor on any
-- scheduler, whose production state is unverified): migration 20261126133000 makes
-- the invitee's RLS policy hide invites past expires_at on the server.
--
-- THE SWEEP MUST NEVER BREAK THE JOB (phase 5 independent review, finding F2).
-- Expiring a pending invite is only collision-free once migration 20261126134000 has
-- replaced the old UNIQUE (shop_id, email, status) with a partial unique index on
-- pending rows. Under the old constraint, a pending invite whose (shop, e-mail)
-- already has an 'expired' row cannot become 'expired' (23505), and because this
-- function is one transaction, that one error would abort the WHOLE job (audit-log
-- retention, queue purge, invite deletion) on every run. A "run both in file order"
-- comment is not a guarantee: 134000 deliberately REFUSES in several situations
-- (it deletes nothing and changes nothing), after 131000 has already committed.
--
-- Options considered
--   A. Merge the sweep into 134000 so both commit or neither does. Rejected as the sole
--      protection: it still depends on every environment applying exactly that sequence,
--      does nothing for an environment that already holds this function, and cannot
--      protect against later drift (a constraint re-added by hand).
--   B. Gate the sweep on the catalog (only when the old constraint is gone and the new
--      index is valid). Rejected: couples the function to object names, and it would
--      also skip sweeps that would not collide at all.
--   C. (CHOSEN) Contain the failure where it happens. The sweep runs in its own
--      sub-transaction; if it hits a uniqueness conflict it is rolled back as a unit
--      and retried ROW BY ROW, each row in its own sub-transaction, so every invite that
--      CAN be expired is, and only the conflicting ones are left pending. Everything
--      else the job does is unaffected. It is correct for every state of the schema
--      (pending migration, refused migration, drift, fully migrated) without relying on
--      migration order.
--
-- Behaviour of the sweep now
--   * Normal case (no conflicts, which is every case once 134000 is applied): one
--     UPDATE, "invites_expired" = rows expired, "invites_expiry_skipped" = 0.
--   * Conflict case (old constraint still present and an expired row already exists for
--     the same shop and e-mail): the conflicting invites stay 'pending' and are COUNTED in
--     "invites_expiry_skipped" (never in "invites_expired"), a WARNING is written to the
--     database log, and the job completes. The next run, after 134000 has been applied,
--     expires them: nothing is lost or forgotten.
--   * Only THE expected conflict is contained, identified from the error itself
--     (GET STACKED DIAGNOSTICS: schema public, table shop_invites, constraint
--     shop_invites_shop_id_email_status_key). Every other error, including an unrelated
--     unique_violation (23505) from another constraint, table or a trigger, is re-raised
--     with its original message and SQLSTATE and aborts the job: it must not be masked.
--     Once 134000 has replaced that constraint the expected conflict can no longer
--     occur (an UPDATE to 'expired' leaves the partial index), so after 134000 every 23505
--     is unexpected and is never swallowed.
--   * "invites_expired" always means rows actually changed by THIS run. A skipped row is
--     never reported as expired.
--
-- Sub-transaction limits (option C, row-by-row fallback). Each PL/pgSQL BEGIN ... EXCEPTION
-- block is one sub-transaction. PostgreSQL caches 64 sub-transaction ids per backend; beyond
-- that the backend is marked "suboverflowed" for the rest of the transaction and other
-- sessions' snapshots have to consult pg_subtrans, which slows them down. The fallback runs
-- ONLY while the old constraint still exists AND at least one conflict was hit, and it opens
-- one sub-transaction per stale pending invitation (conflicting or not). Stale pending
-- invitations are bounded by what owners sent in the last expires_at window (7 days), so a
-- realistic backlog is tens to a few hundreds of rows; that can exceed 64 and briefly degrade
-- concurrent snapshots, but it is bounded, transient (one weekly run) and ends when 134000 is
-- applied. It is not unbounded and was not measured. A backlog in the many thousands in that
-- state would call for expiring in batches instead; nothing here limits the batch size.
--
-- Signature, SECURITY DEFINER and the service_role-only EXECUTE grant (phase 2)
-- are unchanged; CREATE OR REPLACE keeps the ACL, search_path is restated.
-- Result keys: the existing ones (audit_logs_deleted, sync_queue_deleted, invites_deleted,
-- pruned_at), invites_expired, and the new invites_expiry_skipped.
-- Refuses to run (changing nothing) if prune_old_data is neither the 042 definition (all its
-- identifiers present, no other table touched) nor this migration's own (marked). Idempotent, atomic.

BEGIN;

DO $$
DECLARE
  v_src    text;
  v_marker boolean;
  v_other  text;
  v_need   text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.prune_old_data()');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.prune_old_data() does not exist (nothing changed)';
  END IF;

  -- The body must be the 042 definition or this migration's own (marked) definition. A single
  -- substring is too weak (any later body mentioning one identifier would be overwritten), so:
  -- every identifier and interval of the 042 body must be present ...
  FOREACH v_need IN ARRAY ARRAY[
    'v_audit_deleted', 'v_queue_deleted', 'v_invites_deleted',
    'audit_logs_deleted', 'sync_queue_deleted', 'invites_deleted',
    '1 year', '90 days'
  ] LOOP
    IF position(v_need IN v_src) = 0 THEN
      RAISE EXCEPTION 'Precondition failed: prune_old_data is not the 042/057 definition (missing "%") (nothing changed)', v_need;
    END IF;
  END LOOP;

  -- ... it must be marked as ours if (and only if) it contains the sweep ...
  v_marker := position('[invite-expiry:begin]' IN v_src) > 0;
  IF v_marker <> (position('[invite-expiry:end]' IN v_src) > 0) THEN
    RAISE EXCEPTION 'Precondition failed: prune_old_data has an incomplete invite-expiry marker (nothing changed)';
  END IF;
  IF NOT v_marker AND position('invites_expired' IN v_src) > 0 THEN
    RAISE EXCEPTION 'Precondition failed: prune_old_data is not the 042/057 definition (unmarked invite expiry) (nothing changed)';
  END IF;

  -- ... and it may touch no table besides the three it is known to clean.
  SELECT string_agg(DISTINCT lower(m[1]), ', ') INTO v_other
    FROM regexp_matches(v_src, '(?:FROM|UPDATE|JOIN|INTO)\s+public\.(\w+)', 'gi') AS m
   WHERE lower(m[1]) NOT IN ('audit_logs', 'sync_queue', 'shop_invites');
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'Precondition failed: prune_old_data touches unknown table(s) % (nothing changed)', v_other;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.prune_old_data()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_audit_deleted         bigint;
  v_queue_deleted         bigint;
  v_invites_deleted       bigint;
  v_invites_expired       bigint := 0;
  v_invites_expiry_skipped bigint := 0;
  v_row                   record;
  v_schema                text;
  v_table                 text;
  v_constraint            text;
BEGIN
  -- [invite-expiry:begin] A failed accept cannot persist 'expired' (its RAISE rolls
  -- the UPDATE back), so pending invites past expires_at are expired here.
  -- The sweep can never abort the job: see the header (option C).
  BEGIN
    UPDATE public.shop_invites
    SET status = 'expired'
    WHERE status = 'pending'
      AND expires_at < now();
    GET DIAGNOSTICS v_invites_expired = ROW_COUNT;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_schema = SCHEMA_NAME, v_table = TABLE_NAME, v_constraint = CONSTRAINT_NAME;
    -- Contain ONLY the known historical conflict; anything else is re-raised unchanged.
    IF v_schema IS DISTINCT FROM 'public' OR v_table IS DISTINCT FROM 'shop_invites'
       OR v_constraint IS DISTINCT FROM 'shop_invites_shop_id_email_status_key' THEN
      RAISE;
    END IF;
    -- The UPDATE above was rolled back as a unit (nothing was expired). Retry row by
    -- row so every invite that can be expired still is; only the conflicting ones stay.
    v_invites_expired := 0;
    FOR v_row IN
      SELECT id FROM public.shop_invites
       WHERE status = 'pending' AND expires_at < now()
       ORDER BY created_at, id
    LOOP
      BEGIN
        UPDATE public.shop_invites SET status = 'expired' WHERE id = v_row.id AND status = 'pending';
        IF FOUND THEN
          v_invites_expired := v_invites_expired + 1;
        END IF;
      EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_schema = SCHEMA_NAME, v_table = TABLE_NAME, v_constraint = CONSTRAINT_NAME;
        IF v_schema IS DISTINCT FROM 'public' OR v_table IS DISTINCT FROM 'shop_invites'
           OR v_constraint IS DISTINCT FROM 'shop_invites_shop_id_email_status_key' THEN
          RAISE;
        END IF;
        v_invites_expiry_skipped := v_invites_expiry_skipped + 1;
      END;
    END LOOP;
    IF v_invites_expiry_skipped > 0 THEN
      RAISE WARNING 'prune_old_data: % pending invitation(s) past expires_at were NOT expired (old uniqueness rule shop_invites_shop_id_email_status_key still in force; apply migration 20261126134000); % expired',
        v_invites_expiry_skipped, v_invites_expired;
    END IF;
  END;
  -- [invite-expiry:end]

  -- Audit logs older than 1 year
  DELETE FROM public.audit_logs
  WHERE created_at < now() - interval '1 year';
  GET DIAGNOSTICS v_audit_deleted = ROW_COUNT;

  -- Synced sync_queue entries older than 90 days
  DELETE FROM public.sync_queue
  WHERE status = 'synced'
    AND created_at < now() - interval '90 days';
  GET DIAGNOSTICS v_queue_deleted = ROW_COUNT;

  -- Expired or rejected invites older than 90 days
  DELETE FROM public.shop_invites
  WHERE status IN ('expired', 'rejected')
    AND created_at < now() - interval '90 days';
  GET DIAGNOSTICS v_invites_deleted = ROW_COUNT;

  RETURN jsonb_build_object(
    'audit_logs_deleted',      v_audit_deleted,
    'sync_queue_deleted',      v_queue_deleted,
    'invites_deleted',         v_invites_deleted,
    'invites_expired',         v_invites_expired,
    'invites_expiry_skipped',  v_invites_expiry_skipped,
    'pruned_at',               now()
  );
END;
$$;

COMMIT;
