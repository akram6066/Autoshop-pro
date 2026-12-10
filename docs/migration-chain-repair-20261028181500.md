# Migration chain repair: `20261028181500_hard_delete_products_and_low_stock_fix.sql`

## What failed

A fresh `supabase db reset` (or any new environment) stopped at this file with
`ERROR: conflicting or redundant options`. The file's `void_sale` was declared

```sql
CREATE OR REPLACE FUNCTION public.void_sale(p_sale_id uuid, p_shop_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
  ...
$$ LANGUAGE plpgsql SECURITY DEFINER;      -- LANGUAGE (and SECURITY DEFINER) given twice
```

PostgreSQL refuses a repeated `LANGUAGE`. Two later migrations
(`20261123115000`, `20261123120000`) then aborted on their own preconditions
because they depend on this file having run.

## Why production is not affected

| Question                                                      | Answer (from the repository history)                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When was it introduced?                                       | Commit `dd04521` (2026-10-29) created the file with ONE trailing `LANGUAGE plpgsql SECURITY DEFINER` and no header attributes. Commit `0ad3973` (2026-11-02) **edited the already-applied file**: it added `LANGUAGE`/`SECURITY DEFINER`/`SET search_path` to the `void_sale` header (leaving the trailer, hence the duplicate) and changed `role IN ('owner','manager')` to `role = 'owner'` in `void_sale` and `manage_product`.                                                                 |
| What did production apply?                                    | Production's migration history ends at `20261028181500` (earlier audit, read-only). The version applied is the pre-`0ad3973` one (the only one that can run).                                                                                                                                                                                                                                                                                                                                      |
| Was anything besides `void_sale` and `manage_product` edited? | No. `git diff dd04521 0ad3973` has four hunks, all inside those two functions.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Does the CLI notice an edited file?                           | No. `supabase db push` compares version strings only; it never re-runs or checksums a recorded version. So neither the edit in `0ad3973` nor the repair below changes what a push does against production.                                                                                                                                                                                                                                                                                         |
| Does the final schema depend on the edited parts?             | No. `void_sale`, `manage_product` and `bulk_delete_products` are redefined by later migrations (e.g. `20261030183000_fix_void_sale_user_role_enum`, `20261124100000`, `20261126100000`); `tests/db/chainRepair.db.test.ts` proves the final bodies differ from this file's. `get_low_stock_products`, `trigger_check_stock_levels` and `prevent_inventory_movement_mutation` are still defined by this file and are byte-identical to what production applied (they were not in the edited hunks). |
| What would the old `role IN ('owner','manager')` have done?   | `manager` is not a value of enum `user_role`; the comparison raises `invalid input value for enum user_role` at run time. That is why a later migration re-defined these functions; it is one more reason the final state does not rely on this file.                                                                                                                                                                                                                                              |

## The repair that was made

One token and a comment, in place (`git diff` shows 9 insertions, 1 deletion):

- the trailer `$$ LANGUAGE plpgsql SECURITY DEFINER;` after `void_sale` became `$$;`, so the header's attributes are the single source;
- a `REPAIR NOTE` comment records why.

## Options considered

1. **Edit in place (chosen).** Smallest change; fresh installs work with the repository files verbatim; no production effect (above). Cost: the file no longer matches the statements text the CLI stored in `supabase_migrations.schema_migrations.statements` for that version (it already did not match after `0ad3973`). Anyone diffing history rows against files will see it; this document is the explanation.
2. Leave the file and carry a patch in tooling (what `tests/db/fullChain.ts` did until now). Rejected: every fresh environment needs the patch; `supabase db reset` still fails.
3. Add a new earlier-sorting migration that pre-creates something so the later statement succeeds. Rejected: there is nothing to pre-create; the statement itself is invalid.
4. Re-version (rename) the file. Rejected: renaming an applied version makes the CLI report a remote version missing locally and demand `migration repair`.

## Guard against recurrence

`tests/db/chainRepair.db.test.ts` lints every `CREATE FUNCTION` in `supabase/migrations` for a repeated `LANGUAGE` or `SECURITY` clause and applies the chain with the repository files verbatim (the only remaining in-memory patch is `CREATE INDEX CONCURRENTLY`, a PGlite transaction artefact: the CLI runs statements one at a time).

## Not verified

A fresh install on a **real** Supabase stack (extensions, `pg_cron`, `pg_net`, Realtime, Storage). PGlite loaded all 138 files, but only a local `supabase start` / scratch project proves it.
