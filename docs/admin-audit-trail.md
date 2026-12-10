# Admin audit trail: what it guarantees and what it does not

Table: `public.admin_audit_log` (migrations `20261209100000` and `20261209150000`).

## Guarantees

- **Append-only through the application.** `service_role` holds only INSERT and SELECT. UPDATE, DELETE,
  TRUNCATE, REFERENCES and TRIGGER are revoked, and `anon`/`authenticated` have no access at all.
- **Trigger backstop.** Triggers reject UPDATE/DELETE/TRUNCATE even from a role that regains the privilege.
- **Survives deletion of what it describes.** No foreign keys: purging a business or user keeps its history.
- **Audit-first for sensitive changes.** Billing, plan, settings, role, suspension, delete/purge, restore and
  log-prune actions write the record BEFORE acting. If it cannot be written the change is refused. If the change
  then fails, an `<action>.failed` record is appended. Purges also append `...completed` / `...partial`.
- **Creating an administrator is atomic in effect:** if the record cannot be written the new account is removed.
- **Security events:** `admin.login` (one per sign-in) and `admin.access_denied` (one per permission per hour) are
  deduplicated by a unique index, so repeated attempts cannot flood the table. They never block the request.
- Secret-looking keys (password, token, api key, service role...) are redacted before storage.

## Limits (immutability is NOT absolute)

- The **table owner** (`postgres`) and any **database superuser** can still alter, disable triggers on, or drop the
  table. Postgres cannot prevent this from inside the database.
- Anyone holding the service-role key can still INSERT forged rows (not edit or remove existing ones).
- Routine, reversible actions (inquiry handling, support tickets) use best-effort audit: a failed write is logged
  to the server log but does not block the action.
- Sign-in events are recorded when an admin enters `/admin`, not at the auth server, and a denied attempt by a
  signed-out visitor has no identity to record.
- For tamper-evidence, copy the table to an external, write-once log store (for example a scheduled export to
  object storage with retention lock) and restrict who holds the owner credentials.

Rollback of the privilege change: `GRANT UPDATE, DELETE, TRUNCATE ON public.admin_audit_log TO service_role;`
