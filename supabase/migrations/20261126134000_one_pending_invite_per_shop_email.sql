-- 20261126134000_one_pending_invite_per_shop_email.sql
--
-- Replace UNIQUE (shop_id, email, status) on shop_invites with a partial unique index:
-- at most ONE PENDING invitation per (shop_id, email). Phase 5 findings N1 and N2.
--
-- THE RULE THAT WAS INTENDED. 020_invite_system.sql declared
--     UNIQUE (shop_id, email, status) -- Prevent multiple pending invites to same person for same shop
-- The comment states the intent: only PENDING invitations must be unique. The
-- constraint says more: it forbids two rows in ANY status for one (shop, email).
-- Invitation history is a log; the same person is legitimately invited, expires,
-- is re-invited, accepts, is removed, is invited and accepts again. Every
-- terminal status therefore needs to repeat.
--
-- WHAT BROKE (each reproduced in tests/db/inviteUniqueness.db.test.ts against the
-- old constraint):
--   N2  create_shop_invite() expires the previous pending invite and inserts a new
--       one. The 1st and 2nd invitation to one e-mail work; the 3rd fails with
--       "duplicate key ... shop_invites_shop_id_email_status_key", because two rows
--       are already 'expired' for that (shop, email). An owner could not invite the
--       same address a third time.
--   N1  prune_old_data() (20261126131000) marks pending invites past expires_at as
--       'expired'. When an 'expired' row already exists for the same (shop, email)
--       the UPDATE violates the constraint (see 131000: the function now contains that
--       failure, so a pending or refused 134000 can no longer break the weekly job).
--   Same family, found while analysing every status writer:
--       accept_shop_invite()  pending -> 'accepted' fails the second time the same
--                             person is invited to the same shop and accepts
--                             (e.g. removed from the shop, then re-invited);
--       reject_shop_invite()  pending -> 'rejected' fails the second rejection.
--
-- EVERY PATH THAT CHANGES INVITATION STATUS (checked): create_shop_invite (pending ->
-- expired, INSERT pending), accept_shop_invite (pending -> accepted), reject_shop_invite
-- (pending -> rejected), prune_old_data (pending -> expired; DELETE expired / rejected
-- older than 90 days), the 057 backfill (expires_at only), admin shop deletion
-- (DELETE). Clients never write the table. All of them read or write status
-- 'pending' through a single row; none relies on uniqueness of any other status.
-- No ON CONFLICT clause refers to the constraint.
--
-- WHY THE PARTIAL INDEX IS SAFE.
--   * It enforces exactly the intended rule and nothing else; a second pending
--     invite for the same shop and e-mail is still refused (23505). Under concurrency
--     (two simultaneous create_shop_invite calls) PostgreSQL's unique index arbitrates:
--     one wins, the other gets the unique violation. That reasoning is standard
--     PostgreSQL behaviour; it was NOT demonstrated here (PGlite has one connection).
--   * Any data that satisfies the old constraint satisfies the new index (the old
--     rule was strictly stronger), so creating it cannot fail on existing data. The
--     precondition still checks, and refuses with a clear message instead of
--     deleting anything.
--   * E-mail case: every writer stores lower(trim(email)) (create_shop_invite), so
--     (shop_id, email) already means "per person". Not changed.
--   * The old constraint's index also served look-ups by (shop_id, email, status); the
--     new partial index serves the pending look-ups the functions actually run, and the
--     table keeps idx_shop_invites_email and idx_shop_invites_shop_id.
--
-- THE OLD RULE IS DROPPED ONLY AFTER ITS REPLACEMENT IS PROVEN (phase 5 independent
-- review, finding F1). An earlier draft ran "CREATE UNIQUE INDEX IF NOT EXISTS" and then
-- dropped the old constraint unconditionally. If any other relation already carried the
-- index name (an index on another table, or any relation of that name), PostgreSQL skipped
-- the creation silently and the constraint was still dropped: the migration reported
-- success and left NO uniqueness rule at all (reproduced). Now, in one DO block:
--   1. the name must be free, or already be an index on shop_invites; a relation of any
--      other kind or on any other table with that name is refused;
--   2. if the index is absent it is built with a plain CREATE UNIQUE INDEX (never
--      IF NOT EXISTS); if it exists it is the one verified in step 3;
--   3. the index, built or pre-existing, is VERIFIED from the catalogs: it belongs to
--      shop_invites, is a btree, is unique, valid, ready and live, is not a primary key,
--      and its definition is EXACTLY
--         (shop_id, email) WHERE (status = 'pending')
--      with no INCLUDE columns, no expressions, no non-default operator class, collation,
--      sort order or NULLS NOT DISTINCT (pg_get_indexdef prints any of those, so the
--      exact-text match rules them out);
--   4. only then is the old constraint dropped, and its absence is asserted afterwards.
-- Any failed step raises, which rolls the whole file back: the old constraint stays,
-- nothing is built, nothing is deleted. A previously (even partially) applied state is
-- re-verified rather than trusted.
--
-- NOTHING IS DELETED OR REWRITTEN: no DML at all. Existing invitation rows (every
-- status) are untouched.
--
-- LOCKING (phase 5 independent review, round 2). The first thing this file does is take an
-- ACCESS EXCLUSIVE lock on public.shop_invites, with SET LOCAL lock_timeout = '5s', and only
-- then run the duplicate check, the build, the verification and the drop. Why up front:
--   * Escalation. Taking SHARE (index build) and later ACCESS EXCLUSIVE (DROP CONSTRAINT) in
--     two steps, after a plain read, can deadlock with a transaction that reads and then writes
--     the table (accept_shop_invite does SELECT then UPDATE): it holds ACCESS SHARE and waits for
--     ROW EXCLUSIVE behind our SHARE, while we wait for ACCESS EXCLUSIVE behind its ACCESS SHARE.
--     PostgreSQL would abort one of the two. One strongest lock, requested once, before anything
--     else, removes that cycle for this table (this file touches no other user table).
--   * Bounded wait. A request for ACCESS EXCLUSIVE queues behind a long-running transaction and
--     every later query on the table queues behind IT. With the timeout the request gives up after
--     5 seconds with "lock_not_available" (SQLSTATE 55P03), reported as a precondition failure; the
--     whole file rolls back (nothing built, old constraint untouched) and can simply be re-run in a
--     quiet moment. 5 s is an explicit conservative value: shop_invites holds one row per invitation
--     sent, so once the lock is held the file finishes in milliseconds, and a wait that exceeds a few
--     seconds means a transaction is genuinely in the way. No setting or environment variable is
--     read: this repository's migrations have no convention for configurable timeouts (they are plain
--     SQL files run by "supabase db push"), so the value is a literal on the SET LOCAL line.
--   * SET LOCAL ends with the transaction (COMMIT or ROLLBACK): nothing leaks into the session.
-- WHAT IS BLOCKED WHILE THE LOCK IS HELD (milliseconds, from the lock being granted to COMMIT):
-- every statement on shop_invites, reads included. Found by searching src/ and the migrations for
-- the table: the invitee's Invites list (useInvites in src/hooks/useTeam.ts, which reads
-- shop_invites through RLS), create_shop_invite, accept_shop_invite, reject_shop_invite, the weekly
-- prune_old_data() (its sweep and its DELETE), the admin shop-deletion actions
-- (src/app/admin/shops/_actions.ts DELETE FROM shop_invites; a shops delete also cascades here), and
-- deleting an auth user (inviter_id is ON DELETE SET NULL, 027). They WAIT (they do not fail) and run
-- when the file commits. Before the lock is granted, new statements on the table queue behind the
-- request, so a stuck transaction would stall them for up to 5 s; that is the cost of the bounded
-- wait and the reason to run this at a quiet moment. Not verified: whether any other function or
-- policy reads shop_invites indirectly beyond what that search shows.
-- WHAT THIS DOES NOT PROVE: none of this was exercised with two real connections. The test suite
-- (PGlite, one connection) checks that the lock is taken first and is not leaked, and that a
-- lock_not_available failure leaves everything unchanged; it cannot create lock contention.
-- No DML: CREATE UNIQUE INDEX (not CONCURRENTLY, which cannot run inside this transaction) builds
-- over a tiny table.
--
-- Order: prune_old_data() (20261126131000) no longer depends on this file for correctness
-- (it contains uniqueness conflicts itself), but only expires every stale invitation once
-- this rule is in place.
--
-- Refuses to run, changing nothing, if: shop_invites is missing; the old constraint
-- exists with a different definition; the index name is taken by anything but a correct
-- index on shop_invites; some OTHER unique rule exists on the table (it would not be what
-- this file was written against); or more than one pending invitation already exists for a
-- (shop, e-mail) pair. Idempotent, atomic. Recovery: forward-fix (recreate the old
-- constraint only if every (shop, email, status) triple is unique again).

BEGIN;

-- ─── 0. Bounded wait, then the strongest lock, BEFORE anything reads or changes the table ─
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.shop_invites') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.shop_invites does not exist (nothing changed)';
  END IF;
  BEGIN
    LOCK TABLE public.shop_invites IN ACCESS EXCLUSIVE MODE;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'Precondition failed: could not lock public.shop_invites within 5 seconds; another transaction is using it. Nothing was changed and the old constraint is intact; re-run at a quiet moment'
      USING ERRCODE = 'lock_not_available';
  END;
END $$;

-- ─── 1. Preconditions on the table and its existing rules ─────────────────────
DO $$
DECLARE
  v_def   text;
  v_other int;
  v_dups  int;
BEGIN
  IF to_regclass('public.shop_invites') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: public.shop_invites does not exist (nothing changed)';
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.shop_invites'::regclass AND c.conname = 'shop_invites_shop_id_email_status_key';
  IF v_def IS NOT NULL AND v_def <> 'UNIQUE (shop_id, email, status)' THEN
    RAISE EXCEPTION 'Precondition failed: constraint shop_invites_shop_id_email_status_key is %, not the 020 definition (nothing changed)', v_def;
  END IF;

  -- Any other uniqueness rule (besides the primary key, the old constraint and our
  -- index) means the table is not what this migration was written against.
  SELECT count(*) INTO v_other
    FROM pg_index i
   WHERE i.indrelid = 'public.shop_invites'::regclass AND i.indisunique AND NOT i.indisprimary
     AND i.indexrelid NOT IN (
       SELECT c.conindid FROM pg_constraint c
        WHERE c.conrelid = 'public.shop_invites'::regclass AND c.conname = 'shop_invites_shop_id_email_status_key')
     AND (SELECT relname FROM pg_class WHERE oid = i.indexrelid) <> 'shop_invites_one_pending_per_shop_email';
  IF v_other > 0 THEN
    RAISE EXCEPTION 'Precondition failed: shop_invites has % other unique rule(s) this migration does not know (nothing changed)', v_other;
  END IF;

  SELECT count(*) INTO v_dups FROM (
    SELECT 1 FROM public.shop_invites WHERE status = 'pending' GROUP BY shop_id, email HAVING count(*) > 1
  ) d;
  IF v_dups > 0 THEN
    RAISE EXCEPTION 'Precondition failed: % (shop, e-mail) pair(s) already have more than one PENDING invitation; resolve them by hand (this migration deletes nothing) (nothing changed)', v_dups;
  END IF;
END $$;

-- ─── 2. Establish the replacement index, VERIFY it, and only then drop the old rule ─
DO $$
DECLARE
  c_idx    constant text := 'shop_invites_one_pending_per_shop_email';
  c_con    constant text := 'shop_invites_shop_id_email_status_key';
  c_def_re constant text :=
    '^CREATE UNIQUE INDEX shop_invites_one_pending_per_shop_email ON (public\.)?shop_invites USING btree \(shop_id, email\) WHERE \(status = ''pending''::(public\.)?invite_status\)$';
  v_rel    record;
  v_exists boolean;
  v_ix     record;
BEGIN
  -- (a) The name must be free, or already an index on shop_invites. Anything else that
  --     carries it (an index on another table, a table, view, sequence, ...) would make a
  --     skipped CREATE look like success.
  SELECT c.relkind::text AS kind, i.indrelid
    INTO v_rel
    FROM pg_class c
    LEFT JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relnamespace = 'public'::regnamespace AND c.relname = c_idx;
  v_exists := FOUND;
  IF v_exists AND (v_rel.kind <> 'i' OR v_rel.indrelid IS DISTINCT FROM 'public.shop_invites'::regclass) THEN
    RAISE EXCEPTION 'Precondition failed: the name % is already used by a relation that is not an index on public.shop_invites (relkind %) (nothing changed)',
      c_idx, v_rel.kind;
  END IF;

  -- (b) Build it when absent. Plain CREATE, never IF NOT EXISTS: a name clash must be an error.
  IF NOT v_exists THEN
    EXECUTE format('CREATE UNIQUE INDEX %I ON public.shop_invites (shop_id, email) WHERE status = ''pending''', c_idx);
  END IF;

  -- (c) Verify what is there now, whether it was just built or was already present.
  SELECT i.indrelid, i.indisunique, i.indisvalid, i.indisready, i.indislive, i.indisprimary,
         am.amname, pg_get_indexdef(i.indexrelid) AS def
    INTO v_ix
    FROM pg_index i
    JOIN pg_class c  ON c.oid = i.indexrelid
    JOIN pg_am    am ON am.oid = c.relam
   WHERE i.indexrelid = to_regclass('public.' || c_idx);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Verification failed: index % does not exist after creation (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF v_ix.indrelid IS DISTINCT FROM 'public.shop_invites'::regclass THEN
    RAISE EXCEPTION 'Verification failed: index % does not belong to public.shop_invites (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF v_ix.amname <> 'btree' THEN
    RAISE EXCEPTION 'Verification failed: index % is not a btree index (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF NOT v_ix.indisunique OR v_ix.indisprimary THEN
    RAISE EXCEPTION 'Verification failed: index % is not a plain unique index (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF NOT v_ix.indisvalid THEN
    RAISE EXCEPTION 'Verification failed: index % is not valid (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF NOT v_ix.indisready THEN
    RAISE EXCEPTION 'Verification failed: index % is not ready (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF NOT v_ix.indislive THEN
    RAISE EXCEPTION 'Verification failed: index % is not live (the old constraint was NOT dropped)', c_idx;
  END IF;
  IF v_ix.def !~ c_def_re THEN
    RAISE EXCEPTION 'Precondition failed: index % exists with another definition: % (the old constraint was NOT dropped)', c_idx, v_ix.def;
  END IF;

  -- (d) Only now is the old rule redundant. IF EXISTS keeps a re-run of an applied file safe.
  EXECUTE format('ALTER TABLE public.shop_invites DROP CONSTRAINT IF EXISTS %I', c_con);

  -- (e) Post-condition: the old rule is gone and the replacement is still in place.
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.shop_invites'::regclass AND conname = c_con) THEN
    RAISE EXCEPTION 'Post-condition failed: constraint % still exists', c_con;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.' || c_idx) AND indisvalid AND indisready) THEN
    RAISE EXCEPTION 'Post-condition failed: index % is not valid and ready', c_idx;
  END IF;
END $$;

COMMIT;
