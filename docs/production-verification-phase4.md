# Production verification checklist (read-only) — Phase 4

**Nothing in this file has been run.** No production connection was made while preparing it. Everything the previous phases proved was proved on PGlite (PostgreSQL 16 in WASM, stubbed Supabase roles / auth schema / default privileges). That says what the repository's SQL does on a database built from the repository; it says nothing about the real project's ACLs, owners, extensions, history or settings. These checks close that gap.

## How to run

- **A. SQL Editor** (Dashboard → SQL Editor, role `postgres`): every statement below is a single `SELECT`. Paste one at a time, export each result (CSV) and keep it with the date. Do not paste anything that is not a `SELECT`.
- **B. Dashboard** inspection: settings that live outside the database; no SQL can read them reliably.
- **C. Your machine with the CLI** (`supabase migration list --linked`, `supabase db diff --linked`): needs your credentials, Docker for `db diff`, and _does connect to production_ (read-only). Optional; section 9 gives the SQL-only alternative.

## What is verified and what is NOT

- **Verified (locally, PGlite):** the _expected values_ in this file, i.e. what the repository's migration chain produces. Nothing else.
- **UNVERIFIED — production-side assumptions** (each is marked _[unverified]_ where it appears): the migration history, whether pg_cron / Vercel Cron actually run anything, `CRON_SECRET`, role ownership and default privileges, extensions, Data API settings, backups, the deployed commit. They come from an earlier read-only audit dated 2026-11-17 (production `tbirpvztkbkajbwdquaz`, last observed 16 migrations behind, no staging project, no backups) and from reading the repository. They are **stale or inferred**, not current facts.

Expect **many** differences on the first run until the migrations are applied; the point of the first run is to get the baseline, not a clean result.

Expected values below are what the **local chain** produces after all migrations in `supabase/migrations`. A difference means "not applied yet" or "drift" — decide which using section 9.

---

## 1. (A) Relations: kind, owner, RLS, FORCE RLS, options, ACL

```sql
SELECT c.relname,
       CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned' WHEN 'v' THEN 'view'
                      WHEN 'm' THEN 'matview' WHEN 'f' THEN 'foreign' END AS kind,
       pg_get_userbyid(c.relowner) AS owner,
       c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
       c.reloptions, c.relacl::text AS acl
FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
ORDER BY c.relname;
```

Expect: every `table` has `rls = true`; `force_rls = false` everywhere (deliberate: the SECURITY DEFINER RPCs rely on the owner bypassing RLS); owner `postgres` (a different owner changes who bypasses RLS and who may re-grant: investigate); `products_staff_view.reloptions` contains `security_invoker=true`.

## 2. (A) Effective privileges per role

```sql
SELECT c.relname, r.role,
       has_table_privilege(r.role, c.oid, 'SELECT')     AS sel,
       has_table_privilege(r.role, c.oid, 'INSERT')     AS ins,
       has_table_privilege(r.role, c.oid, 'UPDATE')     AS upd,
       has_table_privilege(r.role, c.oid, 'DELETE')     AS del,
       has_table_privilege(r.role, c.oid, 'TRUNCATE')   AS trunc,
       has_table_privilege(r.role, c.oid, 'REFERENCES') AS refs,
       has_table_privilege(r.role, c.oid, 'TRIGGER')    AS trg
FROM pg_class c
CROSS JOIN (VALUES ('anon'), ('authenticated')) r(role)
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m')
ORDER BY c.relname, r.role;
```

Flag anything that is not in this expected set (Phase 3 migration `20261126120000`):

- `anon`: no `ins/upd/del/trunc/refs/trg` on any relation.
- `authenticated`: no `trunc/refs/trg` anywhere; no `ins/upd/del` on products, product_variants, sales, sale_items, customers, customer_payments, customer_returns, stock_movements, inventory_movements, inventory_levels, transfers, transfer_items, stock_transfers, shops, shop_members, shop_invites, audit_logs, admin_logs, app_settings, subscriptions, mpesa_payments.
- `mv_sales_daily`: no access for `anon` / `authenticated`. `products_staff_view`: `anon` none, `authenticated` select only.

Column-level grants (the `profiles` guard):

```sql
SELECT table_name, column_name, grantee, privilege_type
FROM information_schema.column_privileges
WHERE table_schema = 'public' AND grantee IN ('anon','authenticated','PUBLIC')
  AND privilege_type IN ('INSERT','UPDATE')
  AND table_name IN ('profiles','shops','shop_members','products');
```

Expect only `profiles.full_name` / `UPDATE` for `authenticated`.

## 3. (A) Policies

```sql
SELECT tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, cmd, policyname;
```

Expect 67 policies after Phase 3 (see `docs/db-rls-inventory-phase3.md`); the two dropped ones must be absent:

```sql
SELECT tablename, policyname FROM pg_policies
WHERE (tablename, policyname) IN (('shop_members','authenticated users can join a shop as staff'),
                                  ('profiles','users can insert own profile'));
```

Policies worth a human look (should be explainable one by one):

```sql
-- (1) permissive policies that apply to everyone, or have no / constant USING
SELECT tablename, policyname, cmd, roles, qual FROM pg_policies
WHERE schemaname = 'public' AND permissive = 'PERMISSIVE' AND cmd IN ('SELECT','UPDATE','DELETE','ALL')
  AND (qual IS NULL OR qual = 'true');

-- (2) INSERT / ALL policies with no WITH CHECK, and any policy that trusts user-editable metadata
SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies
WHERE schemaname = 'public'
  AND ((cmd = 'INSERT' AND with_check IS NULL) OR coalesce(qual,'') || coalesce(with_check,'') ~* 'user_metadata');
```

Tables with RLS on and no policy (deny-all to API roles — expected for admin_logs, app_settings, contact_inquiries, trial_eligibility):

```sql
SELECT c.relname FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND c.relrowsecurity
  AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid);
```

## 4. (A) Views and materialized views

```sql
SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.reloptions,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_select
FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v','m');
```

A view without `security_invoker=true` runs with its owner's rights and bypasses RLS. A materialized view has no RLS at all. Neither may be readable by `anon` unless deliberately public.

## 5. (A) Functions: EXECUTE, SECURITY DEFINER, search_path, owner, overloads

```sql
SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
       pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig,
       has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
       has_function_privilege('service_role', p.oid, 'EXECUTE')  AS svc,
       COALESCE((SELECT bool_or(a.grantee = 0) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                  WHERE a.privilege_type = 'EXECUTE'), false)    AS public_exec,
       count(*) OVER (PARTITION BY p.proname)                    AS overloads
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')  -- skip extension functions
ORDER BY p.proname;
```

Expect: `overloads = 1` for every name (a stale overload is invisible to a signature-specific REVOKE); `public_exec = true` for **exactly these 9** non-trigger functions and `false` for every other non-trigger function: `auth_role`, `auth_role_in_shop`, `auth_shop_id`, `auth_shop_ids`, `check_is_owner_by_email`, `is_shop_owner`, `is_shopmate_of_owner`, `level_sync_suspended`, `log_security_event`. They keep PUBLIC execute **on purpose** (RLS helpers evaluated for PUBLIC policies, the login-time owner check, pre-login security logging); do not "fix" them without reading `docs/security-event-logging-proposal.md` and the RLS inventory. Non-trigger functions with `anon = true` are these 9 plus `nairobi_month_start` (an explicit anon grant, no PUBLIC): **10** in total. All of this is the expected value from the local chain (pinned by `tests/db/defaultFunctionPrivileges.db.test.ts`), not an observation of production. The 29 anonymous-executable _trigger_ functions are harmless (not callable directly; EXECUTE is checked only at CREATE TRIGGER).

SECURITY DEFINER functions with no `search_path`:

```sql
SELECT p.proname, pg_get_function_identity_arguments(p.oid) FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
  AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%');
```

Expected: zero rows.

## 6. (A) Schema drift: function-body fingerprints

```sql
SELECT proname, pg_get_function_identity_arguments(oid) AS args,
       md5(replace(prosrc, E'\r', '')) AS md5_prosrc, prosecdef, array_to_string(proconfig, ';') AS config
FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = pg_proc.oid AND d.deptype = 'e')
ORDER BY 1, 2;
```

Compare with `docs/expected-function-fingerprints.md` (generated from the local chain). Name present locally but missing in production → function not created; same name, different hash → an unapplied migration or a hand-edited function. (Carriage returns are stripped on both sides: production bodies applied from CRLF files keep `\r`.)

## 7. (A) Default privileges, roles, ownership, extensions

```sql
SELECT defaclrole::regrole AS for_role, defaclnamespace::regnamespace AS schema,
       defaclobjtype AS objtype, defaclacl::text AS acl
FROM pg_default_acl ORDER BY 1, 2, 3;
```

This is the evidence for the proposals in `supabase/proposals/` (`20261126140000_default_function_privileges.sql`, `20261126141000_default_table_privileges.sql`). **[unverified]** On a stock Supabase project one would expect entries for `postgres` in `public` (objtype `f` and `r`) granting `anon`, `authenticated`, `service_role`, and the same for `supabase_admin`; this is an assumption, and the local test stubs were written to match it, so they are not independent evidence. The proposals no longer depend on it (they state `authenticated`/`service_role` grants explicitly) and refuse to run unless `current_user` is `postgres`. Before adopting, confirm: (1) `SELECT current_user` in the SQL editor is `postgres`; (2) the role that applies migrations (CLI `db push`) is also `postgres`; (3) which role owns the existing objects (section 1 `owner`); (4) whether role `postgres` may alter defaults `FOR ROLE supabase_admin` (the proposals do not try).

```sql
SELECT current_user, session_user, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser;

SELECT r.rolname AS role, m.rolname AS member, am.inherit_option
FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
WHERE r.rolname IN ('anon','authenticated','service_role','authenticator','supabase_admin','postgres');

SELECT rolname, rolbypassrls, rolinherit, rolconfig FROM pg_roles
WHERE rolname IN ('anon','authenticated','authenticator','service_role','postgres','supabase_admin');

SELECT extname, extversion, extnamespace::regnamespace FROM pg_extension ORDER BY 1;
```

Look for: unexpected members of `anon` / `authenticated`; ownership of every `public` object by one expected role; `pg_cron` and `pg_net` presence (the cron jobs and `trigger-trial-billing` depend on them).

Scheduled jobs and what they call:

```sql
SELECT jobid, jobname, schedule, command, username, active FROM cron.job ORDER BY jobid;
```

**[unverified]** The repository's migrations 058 and 063 _attempt_ to schedule `expire_stale_subscriptions` and `prune_old_data` and to unschedule `expire_trials`, but each is inside `IF pg_cron exists ... EXCEPTION WHEN OTHERS THEN NULL`, so a missing extension or a failed `cron.schedule` is silent. Do **not** assume these rows exist: an empty result, or an error that schema `cron` does not exist, means pg_cron is not running them. See section 12.

## 8. (A + B) Exposed schemas and the Data API

SQL can show what the API roles _could_ reach; the actual exposure is a dashboard setting.

(A) Schemas and non-`public` relations reachable by API roles:

```sql
SELECT n.nspname, pg_get_userbyid(n.nspowner) AS owner,
       has_schema_privilege('anon', n.oid, 'USAGE') AS anon_usage,
       has_schema_privilege('authenticated', n.oid, 'USAGE') AS auth_usage
FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema' ORDER BY 1;

SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('public','pg_catalog','information_schema','pg_toast') AND c.relkind IN ('r','v','m','p')
  AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
ORDER BY 1, 2;

SELECT rolname, rolconfig FROM pg_roles WHERE rolname = 'authenticator';  -- may list pgrst.* settings
SELECT * FROM pg_publication_tables WHERE pubname = 'supabase_realtime';   -- tables streamed over Realtime
SELECT id, name, public FROM storage.buckets;                              -- the app is expected to use no Storage
```

(B) **Dashboard → Project Settings → API / Data API** (cannot be read from SQL reliably):

- **Data API enabled?** If the app only needs RPC and a few tables, this is a toggle, not a given.
- **Exposed schemas**: should be `public` only (remove `graphql_public` / `storage` if unused). Extra search path and **Max rows**.
- **API keys**: which keys exist (legacy anon / service*role JWT vs the new publishable / secret keys); confirm the `service_role` key is only in server env (Vercel), never `NEXT_PUBLIC*\*`, and consider rotation if it was ever exposed.
- **Dashboard → Advisors → Security Advisor**: run it and file every `RLS disabled`, `SECURITY DEFINER view`, `function search_path mutable`, `materialized view in API` item; they map one to one onto sections 1–5.

## 9. (A / C) Applied migration history and drift

(A) History as recorded:

```sql
SELECT version, name, array_length(statements, 1) AS statements
FROM supabase_migrations.schema_migrations ORDER BY version;
```

Compare `version` with the file names in `supabase/migrations` (181 files at the time of writing). **[unverified, stale]** The latest recorded version was `20261028181500` when last observed (2026-11-17); the files above that version are what the next push would apply, **in order**. **[unverified for the installed CLI]** From an earlier reading of the CLI's behaviour: it refuses a push when a local file sorts _before_ the remote's latest unless `--include-all`, and it does **not** compare file content with what was recorded, so an edited-after-apply file (like `20261028181500`, see `docs/migration-chain-repair-20261028181500.md`) is invisible to it. Re-check that against the CLI version you actually use (`supabase --version`) before relying on it.

Content drift is checked by section 6 (function bodies) and sections 1–5 (grants, policies, options). There is no SQL-only way to diff table definitions; for that use (C):

- `supabase migration list --linked` — local vs remote versions.
- `supabase db diff --linked --schema public` — schema drift (needs Docker and the DB password). Read-only against production but it **does connect**: run it yourself, not this tooling.

## 10. (B) Other dashboard items that affect database security

- **Authentication**: sign-ups enabled?, e-mail confirmation required?, redirect URL allow-list (password-reset callback), minimum password length, leaked-password protection, MFA, rate limits.
- **Database → Backups / PITR**: **[unverified, stale]** the 2026-11-17 audit found none (free plan); confirm today. A restore point is a precondition for applying any of these migrations.
- **Database → Network restrictions / SSL enforcement**, connection pooler mode.
- **Edge Functions**: `create-staff` must have JWT verification on (`supabase/config.toml` says `verify_jwt = true`; check the deployed setting).
- **Vercel**: server-only env vars (`SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, M-Pesa secrets) present; none with a `NEXT_PUBLIC_` prefix.
- **Logs**: look for 42501 / "permission denied" spikes after any deployment of these migrations.

## 11. Suggested order before anything is applied

1. Take a backup / restore point (section 10).
2. Run sections 1–9 and archive the output (this is the "before").
3. Rehearse the full chain on a **new scratch project** or a local Supabase stack (`supabase start`, Docker), not on production. `20261028181500` now applies on a fresh database.
4. Apply migrations in file order; the recent security ones are `20261126100000` (fail-closed authorization), `…110000` (function privileges / search_path), `…120000` (tables, views), `…130000` (`get_shop_team`), `…131000` (invite expiry housekeeping), `…132000` (`log_security_event`), `…133000` (invitee only sees unexpired invites), `…134000` (one _pending_ invitation per shop and e-mail; `prune_old_data()` in `…131000` no longer fails if this one is pending or refuses, it reports `invites_expiry_skipped` instead; see `docs/invite-uniqueness-rule.md`).
5. Re-run sections 1–9 and diff against the "before" and against the expected values above.
6. Only then consider the three files in `supabase/proposals/` (function defaults, table defaults, one-off scrub of old failed-login rows) and the follow-ups in `docs/security-event-logging-proposal.md`.

## 12. Scheduled jobs, invitations and audit privacy (phase 5)

Nothing here is assumed to work. Each check says what to look at and what it proves.

### 12.1 (B + local) Is the Vercel Cron path deployable and running?

Vercel Cron sends **HTTP GET** with `Authorization: Bearer $CRON_SECRET` and runs **only on production deployments** ([docs](https://vercel.com/docs/schedules/handle-runs)).

- **Local, read-only:** `node scripts/check-cron-deployability.mjs` checks every path in `vercel.json` against git `HEAD` (route tracked, exports GET, checks `CRON_SECRET`, imports tracked). At the time of writing it **FAILS** for all three routes because the committed routes export only POST; `node scripts/check-cron-deployability.mjs --worktree` lists the 9 files that must be committed together. A passing run means the _committed code_ is deployable; it says nothing about production.
- **Dashboard (Vercel):** the **deployed commit** contains those files; **Settings → Environment Variables**: `CRON_SECRET` exists for _Production_ (the route answers 503 without it); **Cron Jobs** tab lists the three jobs, and **Logs** shows recent invocations with status 200 (not 405 / 401 / 503). **[unverified]**: no evidence of any run exists in this repository.

### 12.2 (A) Is pg_cron running anything? **[unverified]**

```sql
SELECT extname, extversion FROM pg_extension WHERE extname IN ('pg_cron', 'pg_net');
SELECT jobid, jobname, schedule, command, active FROM cron.job ORDER BY jobid;
SELECT jobid, status, return_message, start_time FROM cron.job_run_details ORDER BY start_time DESC LIMIT 20;
```

(The `cron` schema does not exist without the extension: an error here is the answer.) Look for `prune-old-data` and `expire-stale-subscriptions` with recent `succeeded` runs.

### 12.3 (A) Invitations: nothing depends on a scheduler

```sql
-- the invitee's policy must contain the expiry test (migration 20261126133000)
SELECT policyname, qual FROM pg_policies WHERE tablename = 'shop_invites' AND policyname = 'users can view own invites';
-- housekeeping backlog (what prune_old_data would expire; harmless if > 0)
SELECT count(*) AS pending_but_expired FROM public.shop_invites WHERE status = 'pending' AND expires_at < now();
```

Expected locally: `qual` contains `expires_at > now()`.

### 12.4 (A) Audit privacy and the logging function

```sql
-- rows that still hold an e-mail or raw error text from before the fix (see the scrub proposal)
SELECT count(*) AS rows_with_pii FROM public.audit_logs
WHERE entity_type = 'security'
  AND payload ?| ARRAY['email','password','error','error_message','token','access_token','refresh_token','authorization','cookie','secret'];
-- is the hardened function in place?
SELECT position('pg_try_advisory_xact_lock' IN prosrc) > 0 AS has_lock,
       position('log-privacy' IN prosrc) > 0              AS has_privacy_filter
FROM pg_proc WHERE oid = 'public.log_security_event(text,jsonb,text)'::regprocedure;
```

Expected after the migration: `has_lock` and `has_privacy_filter` true; `rows_with_pii` is not zero until the one-off scrub in `supabase/proposals/20261126142000_scrub_security_event_pii.sql` has been reviewed and run. Typed e-mails may also exist in backups, Sentry and server logs; this SQL does not reach them.

### 12.5 (A) Invitation uniqueness (N1 / N2) **[unverified]**

Full explanation: `docs/invite-uniqueness-rule.md`. Run before applying anything: it shows whether production still has the original three-column constraint (then `create_shop_invite` already fails on the third invitation to one address) and whether the migration's precondition would pass.

```sql
SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
WHERE conrelid = 'public.shop_invites'::regclass AND contype = 'u';
SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'shop_invites' ORDER BY 1;
SELECT shop_id, email, count(*) AS pending FROM public.shop_invites WHERE status = 'pending' GROUP BY 1, 2 HAVING count(*) > 1;
SELECT status, count(*) AS invitation_rows FROM public.shop_invites GROUP BY 1 ORDER BY 1;
```

Expected on the local chain after `20261126134000`: no unique _constraint_; one partial unique index `shop_invites_one_pending_per_shop_email ... WHERE (status = 'pending'...)`; the third query returns no rows. Before it: the `UNIQUE (shop_id, email, status)` constraint `shop_invites_shop_id_email_status_key`. If the constraint has another name or definition the migration refuses to run.

Two more checks for section 12.5 (also **[unverified]**, never run):

```sql
-- the replacement index must be valid, ready and exactly the intended definition (expected: one row, true, true)
SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname = 'shop_invites_one_pending_per_shop_email' AND i.indrelid = 'public.shop_invites'::regclass;
-- stale invitations still waiting to be expired (should fall to 0 after the first prune run once 134000 is applied)
SELECT count(*) AS pending_past_expiry FROM public.shop_invites WHERE status = 'pending' AND expires_at < now();
```

After applying, the JSON returned by `prune_old_data()` / `/api/admin/run-prune` must show `invites_expiry_skipped: 0`. A non-zero value means the old three-column constraint is still present (the migration did not complete) and a `WARNING` was written to the database log.
