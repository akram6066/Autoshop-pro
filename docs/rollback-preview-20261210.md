# Rollback: preview of `feat/purchasing-and-admin-preview`

Known-good anchor: tag `rollback/pre-preview-20261210` = commit `06dd7d4`
(the tip of `fix/staff-account-scope` before this work). Pushed to origin.

The preview branch adds ~70 migrations (`supabase/migrations/20261028…` to `20261210100000_staff_permissions.sql`)
plus the purchasing, suppliers, transfers, stock-ledger and admin screens.
**Pushing the branch applies no migrations.** CI only runs tests. Code and database roll back separately.

## 1. Code rollback (safe, instant)

Pick the lightest option that fits.

| Situation                                   | Action                                                                                                                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preview looks wrong, nothing is promoted    | Do nothing. A preview serves no customers. Delete the branch or stop using the URL.                                                                                          |
| Bad build was promoted to production        | Vercel dashboard > Deployments > the last good Production deployment > **Promote to Production** (or `npx vercel rollback`). Takes seconds and does not touch git or the DB. |
| Branch was merged and `main` must be undone | `git revert -m 1 <merge-sha>` on a new branch, open a PR, merge. Never force-push `main`.                                                                                    |
| Need the exact old code back                | `git switch -c rollback/restore rollback/pre-preview-20261210`, push, deploy that branch.                                                                                    |

## 2. Database rollback

Migrations are forward-only. Decide **before** applying them anywhere:

1. **Apply to staging first**, never straight to production (`docs/environments-and-staging.md`).
2. Take a backup or snapshot of the target project immediately before `supabase db push`.
3. If something breaks after applying, prefer a **forward fix migration** over undoing.
4. Purchasing, suppliers, restock and invoices only: `docs/supplier-purchasing-rollback.sql`
   (steps and data-loss list in `docs/supplier-purchasing-rollback.md`). Not for production once real purchases exist.
5. Everything else (RBAC, audit, billing, staff permissions, hardening): no tested down-script. Restore from the
   step-2 backup (point-in-time recovery) if a forward fix is not possible.

Order when both must roll back: **code first** (so nothing calls the new RPCs), then database.

## 3. Check the preview is isolated before testing it

The preview must not use production Supabase credentials. In Vercel > Project > Settings > Environment Variables,
confirm the **Preview** scope's `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are the staging project's
(see `docs/environments-and-staging.md`). Crons (`vercel.json`) run only on Production deployments, never on previews.

## 4. Verify after any rollback

- `/login`, `/dashboard`, `/pos` load; one test sale records.
- Sync badge reaches "Synced" (offline queue drains).
- Vercel deployment shows the expected commit; `git describe --tags` matches the intended anchor.
