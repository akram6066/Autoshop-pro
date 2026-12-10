# Invitation uniqueness: one PENDING invitation per shop and e-mail

Migration: `supabase/migrations/20261126134000_one_pending_invite_per_shop_email.sql`
Tests: `tests/db/inviteUniqueness.db.test.ts` (full migration chain on PGlite)
Fixes: phase 5 findings **N1** (weekly prune fails) and **N2** (third invitation fails).

**Status: written and tested locally; not applied anywhere. Nothing here says anything about the production database.** Whether production still has the original constraint, and how many invitation rows it holds, is **[unverified]**; see the checks at the end.

## The rule

> For a given shop and e-mail address there may be **at most one invitation with status `pending`** at any time. Any number of `accepted`, `rejected` and `expired` rows may exist: they are history.

Enforced by a partial unique index:

```sql
CREATE UNIQUE INDEX shop_invites_one_pending_per_shop_email
  ON public.shop_invites (shop_id, email) WHERE status = 'pending';
```

The same e-mail may be pending in different shops at the same time. Different e-mails in one shop are independent.

## What was there, and why it was wrong

`020_invite_system.sql` declared `UNIQUE (shop_id, email, status)` with the comment _"Prevent multiple pending invites to same person for same shop"_. The comment states the intent; the constraint enforces more: no two rows with the **same status** for one (shop, e-mail). Invitation history is a log, so every terminal status has to be able to repeat.

| Failure (reproduced against the old constraint)                                                                                              | Where                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **N2**: the 3rd invitation to one e-mail fails with `duplicate key … shop_invites_shop_id_email_status_key` (two rows are already `expired`) | `create_shop_invite()` expires the previous pending row and inserts a new one                                                                  |
| **N1**: the whole weekly job fails, so audit-log retention, queue purge and invite deletion do not happen either                             | `prune_old_data()` (20261126131000) sets a pending, past-expiry invite to `expired` while an `expired` row exists for the same shop and e-mail |
| Accepting the same person into the same shop a second time fails (e.g. removed, then re-invited)                                             | `accept_shop_invite()` pending → `accepted`                                                                                                    |
| Rejecting twice fails                                                                                                                        | `reject_shop_invite()` pending → `rejected`                                                                                                    |

## Every path that changes invitation status (checked)

| Path                               | Change                                                                            | Needs uniqueness of |
| ---------------------------------- | --------------------------------------------------------------------------------- | ------------------- |
| `create_shop_invite`               | pending → expired (all pending for that shop and e-mail), then INSERT pending     | pending only        |
| `accept_shop_invite`               | pending → accepted                                                                | nothing             |
| `reject_shop_invite`               | pending → rejected                                                                | nothing             |
| `prune_old_data`                   | pending (past `expires_at`) → expired; DELETE expired/rejected older than 90 days | nothing             |
| `057` backfill                     | `expires_at` only                                                                 | nothing             |
| admin shop deletion (service role) | DELETE                                                                            | nothing             |
| client code                        | none: the browser only reads (`useInvites`); direct writes were revoked           | nothing             |

No `ON CONFLICT` clause, code or test refers to the old constraint name. Only `pending` rows are ever contended, so only `pending` needs a uniqueness rule.

## Why the partial index is safe

- It enforces exactly the intended rule. A second pending invite for the same shop and e-mail is still refused with `23505`, including under concurrency (one of two simultaneous `create_shop_invite` calls wins, the other gets the unique violation, as before).
- Data valid under the old constraint is valid under the new index (the old rule was strictly stronger), so creating it cannot fail on existing rows. The migration still checks, and refuses with a clear message rather than deleting anything.
- E-mail case: every writer stores `lower(trim(email))` (`create_shop_invite`), so `(shop_id, email)` already means "per person". If rows with mixed-case addresses exist from some other source, they would be treated as different people; this migration does not change that.

## The migration

- **The old rule is dropped only after its replacement is proven** (review finding F1). An earlier draft ran `CREATE UNIQUE INDEX IF NOT EXISTS` and then dropped the old constraint unconditionally: if anything else already owned the index name (an index on another table, a table, a view, a sequence) PostgreSQL silently skipped the creation, the constraint was still dropped, and the migration reported success on a table with **no** uniqueness rule (reproduced). Now, in one `DO` block:
  1. the name must be free, or already be an index on `shop_invites`; any other relation carrying it is refused;
  2. an absent index is built with a plain `CREATE UNIQUE INDEX` (never `IF NOT EXISTS`);
  3. the index, built or pre-existing, is **verified from the catalogs**: belongs to `shop_invites`, btree, unique, valid, ready, live, not a primary key, and `pg_get_indexdef` is exactly `(shop_id, email) WHERE (status = 'pending'::invite_status)` (any INCLUDE column, expression, non-default operator class or sort order, or `NULLS NOT DISTINCT` shows up in that text and is refused);
  4. only then is the old constraint dropped, and its absence plus the index's validity are asserted afterwards.
     Any failing step raises and rolls the whole file back: the old constraint stays and **is still enforced** (tested by attempting a duplicate), no index is built, nothing is deleted.
- **No DML**: no invitation row, in any status, is deleted or rewritten. A test compares a fingerprint of the whole table before and after.
- Refuses to run, changing nothing, if: `shop_invites` is missing; the old constraint exists with another definition; the index name is taken by anything other than a correct index on `shop_invites`; another unique rule exists on the table; or a (shop, e-mail) pair already has more than one pending invitation (it tells you the count; nothing is deleted).
- Idempotent and atomic. A previously applied or half-applied state is **re-verified, not trusted**. No function, ACL, policy or RLS rule changes (tested).
- **Locking**: `CREATE UNIQUE INDEX` (not concurrent: that cannot run in this transaction) takes a `SHARE` lock that blocks writes while it builds, and `DROP CONSTRAINT` then **upgrades** it to `ACCESS EXCLUSIVE`, held until `COMMIT`. `shop_invites` has one row per invitation sent, which is tiny (a 30,000-row table took milliseconds locally), but a long-running transaction on the table would make the migration wait and queue everything behind it. No `lock_timeout` is set. Confirm the row count and quiet traffic first (check 3 below).
- **Recovery**: forward-fix. The old constraint can be recreated only if every `(shop_id, email, status)` triple is unique again, which the repaired behaviour will not preserve.

## Migration order: the weekly prune no longer depends on it (review finding F2)

`20261126131000` makes `prune_old_data()` expire pending invitations past `expires_at`. Under the _old_ constraint that UPDATE collides when an `expired` row already exists for the same shop and e-mail, and because the function is one transaction the whole weekly job (audit-log retention, queue purge, invite deletion) used to abort. A comment saying "apply both in file order" is not a guarantee: `20261126134000` deliberately **refuses** in several situations, after `131000` has already committed.

Options considered:

| Option                                                                     | Why not (or why)                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Merge the sweep into the index migration so both commit or neither does | Still relies on every environment applying exactly that sequence; does nothing for an environment that already holds the function; cannot protect against later drift (a constraint re-added by hand).                                                                                                                                                                  |
| B. Gate the sweep on the catalog (old constraint gone, new index valid)    | Couples the function to object names; would also skip sweeps that would not collide at all.                                                                                                                                                                                                                                                                             |
| **C. Contain the conflict where it happens (chosen)**                      | The sweep runs in its own sub-transaction. On a `unique_violation` it is rolled back as a unit and retried row by row, each row in its own sub-transaction, so every invitation that **can** be expired is, and only the conflicting ones stay `pending`. Correct for every schema state (pending, refused, partial, drifted, fully migrated) without relying on order. |

Behaviour of `prune_old_data()` now:

- normal case (every case once `134000` is applied): one UPDATE; `invites_expired` = rows expired, `invites_expiry_skipped` = 0;
- conflict case (old constraint still present and an expired row exists for the same shop and e-mail): the conflicting invites stay `pending` and are **counted in `invites_expiry_skipped`, never in `invites_expired`**; a `WARNING` is written to the database log; the job **completes**, including all its other cleanup; the next run, after `134000` is applied, expires them;
- only `unique_violation` is contained; any other error still aborts the job (tested), so real faults are not masked.

The result also reaches the cron response (`/api/admin/run-prune` returns the function's JSON). **Not done, deliberately:** `src/lib/jobs/pruneOldData.ts` still logs only when logs, queue entries, deleted or expired invites are non-zero, so a run whose only news is `invites_expiry_skipped > 0` is visible in the HTTP response and the database log but is not written to the admin log. Adding that is a small follow-up outside this change.

Tests: `tests/db/inviteIndexVerification.db.test.ts` (F1) and `tests/db/inviteMigrationOrdering.db.test.ts` (F2). Replaying the same data against the previous migrations: the previous `131000` **failed** the job (the old audit row was never deleted); the previous `134000` **applied** on a name collision and left no uniqueness rule.

## Read-only checks for the real database (SQL editor) **[unverified]**

None of this has been run. Expected values below are what the local chain produces.

```sql
-- 1. which uniqueness rule does the real table have? (before applying: the 020 constraint; after: only the partial index)
SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
WHERE conrelid = 'public.shop_invites'::regclass AND contype = 'u';
SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'shop_invites' ORDER BY 1;

-- 2. would the migration's precondition pass? must return no rows
SELECT shop_id, email, count(*) AS pending FROM public.shop_invites WHERE status = 'pending' GROUP BY 1, 2 HAVING count(*) > 1;

-- 3. how big is the table (lock duration), and how much history does it hold?
SELECT status, count(*) AS rows FROM public.shop_invites GROUP BY 1 ORDER BY 1;
```

Are N1/N2 live in production? If check 1 shows the `UNIQUE (shop_id, email, status)` constraint, then `create_shop_invite` already fails on the 3rd invitation to an address there (N2 does not depend on any phase 4/5 migration). N1 only exists once `20261126131000` is applied without this migration.

## Not verified / limits

- Two sessions racing for the same (shop, e-mail) cannot be exercised on PGlite (one connection): recorded as a `todo` test. The index is what arbitrates it.
- The real project's data, the real constraint name (a project that renamed it would make the migration refuse), lock duration, and the migration history are unverified.
- A tidy-up that would make `prune_old_data` and `create_shop_invite` tolerate other failures (for example, catching `unique_violation`) was deliberately not added: the root cause was the rule, not the callers.
