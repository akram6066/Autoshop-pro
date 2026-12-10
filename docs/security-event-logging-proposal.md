# `log_security_event`: how it works, the abuse, and the replacement plan

## How anonymous failed-login logging works today

1. `LoginForm.tsx` (browser, before sign-in, anon key) calls `logger.security(supabase, {...})` on a failed login.
2. `src/lib/api/logger.ts` calls `supabase.rpc("log_security_event", { p_event_type, p_payload, p_severity })`.
3. The function is `SECURITY DEFINER`, executable by `anon`, `authenticated`, `service_role`. For an anonymous caller it accepts only `AUTH_FAILURE`, `SUSPICIOUS_REQUEST`, `RATE_LIMIT_EXCEEDED` (else SQLSTATE `42501`) and inserts into `audit_logs` with `user_id = NULL`, `shop_id = NULL`.

Because the call happens before authentication, anon cannot be revoked until failures are logged some other way: revoking now would silently stop recording failed logins, and the form ignores the RPC error.

## The abuse (confirmed, `tests/db/logSecurityEventHardening.db.test.ts`)

Anyone holding the public anon key could insert unlimited rows with payloads of any size, any severity text and any event_type length into the table the owners' audit view and the platform's monitoring read: flooding, hiding real events, storage growth until the yearly prune.

## Step 1 — done in the repository (not applied): bound and anonymise it (migration `20261126132000_harden_log_security_event.sql`, phase 5)

No grant changes; failed logins keep being recorded.

- 30 events per rolling minute per identity (one shared bucket for anonymous callers, one per user id); over the limit the call returns normally and writes nothing, so the login flow never sees an error;
- **exact under concurrency**: each bucket takes `pg_try_advisory_xact_lock` before counting; a call that cannot get the lock is dropped, never queued (a flood cannot hold pooled connections);
- **anonymous severity is at most `warning`** (`critical` becomes `warning`);
- **privacy**: anonymous payloads keep only the keys `reason`, `code`, `path`, `method`, `status`, `attempt` (scalars, 64 characters); signed-in payloads lose `email`, `password`, `error`, `error_message`, `token`, `access_token`, `refresh_token`, `authorization`, `cookie`, `secret`. The login form now sends only `{ reason }` (`authFailureReason`: `invalid_credentials`, `rate_limited`, `network`, `timeout`, `user_banned`, `other`), and old cached bundles that still send the e-mail are scrubbed by the function;
- payload over 4 KB replaced by `{"truncated":true,"original_bytes":N}`; event_type cut to 64 characters;
- the anonymous allow-list and the 42501 refusal are unchanged. Existing rows are cleaned by a separate, reviewed proposal: `supabase/proposals/20261126142000_scrub_security_event_pii.sql`.

Residual risk, accepted for now: the shared anonymous bucket can be saturated, suppressing anonymous events for the rest of the minute (it cannot grow the table by more than 30 rows a minute); near-simultaneous legitimate calls can be dropped by the try-lock; and `inet_client_addr()` is the proxy's address, so there is no per-IP limit in SQL. The lock itself is tested; the "another session holds the lock" branch cannot be exercised on PGlite (one connection) and is recorded as a `todo` test. Note too that the event is sent by the browser, so an attacker who never calls it is never logged: this log is not a detection control.

## Step 2 — proposed: move the write server-side, then revoke anon

1. Add a server route (for example `POST /api/auth/security-event`) that validates the body with Zod, derives the client IP from the trusted proxy header, applies a per-IP limit (the repository already has rate limiting in `src/lib/api`), and writes through the service-role client (`adminDb()` → `log_security_event` or a direct insert).
2. Change `LoginForm.tsx` / `logger.security` to call the route instead of the RPC. Keep the RPC working during rollout so cached PWA bundles do not break.
3. After the new bundle has been the only one in use for a full release cycle (check `audit_logs` for events still arriving through the anon path), run in a new migration: `REVOKE EXECUTE ON FUNCTION public.log_security_event(text, jsonb, text) FROM anon;` and update `tests/db/defaultFunctionPrivileges.db.test.ts`'s allow-list.
4. Verification: a failed login still produces an `AUTH_FAILURE` row; 100 rapid failures from one IP produce at most the route's limit; `has_function_privilege('anon', 'public.log_security_event(text,jsonb,text)', 'EXECUTE')` is false.

Also open: any signed-in user may log any `event_type` (the allow-list applies to anonymous callers only). Rows carry their real `user_id`, so they cannot impersonate, but a signed-in user can still write event names that look like system events; if that matters, apply the allow-list to everyone.

Privacy (done in step 1): the old payload contained the raw typed e-mail and the raw auth error. Rows written before the fix still do until the scrub proposal is reviewed and run; copies may also exist in backups, Sentry and server logs. In the server route (step 2) keep only a reason code.
