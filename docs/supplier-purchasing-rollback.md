# Supplier / purchasing / cost / restock: rollback

Applies to migrations `20261203090000`, `20261203100000`, `20261203110000` (hardening),
`20261203120000` (restock workflow), `20261203130000` (invoice lifecycle) and `20261203140000` (restock corrections).

**Do not run this on production once real purchases, payments or receipts exist.**
It is a development / pre-release escape hatch, not a routine undo. It is one
transaction (`docs/supplier-purchasing-rollback.sql`), and it was run on the full
migration chain in `tests/db/supplierPurchasingRollback.db.test.ts`, which proves
both that the schema returns to its pre-migration state and the data consequences
listed below. Nothing here was run against production.

## Before you run it

1. Export every table in "Irreversible data loss" below. The script does not.
2. Deploy the application version that does not call the new RPCs **first** (or take
   the purchasing screens offline). Otherwise users get "function does not exist".
3. Expect the whole purchasing feature to disappear, not only the restock part. The
   script goes back to before `20261203090000`, so suppliers, payments and receipts
   from the earlier migrations are removed too.

## What is kept

| Kept                                                                                                                                   | Why                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Stock quantities (`inventory_levels`) and the movement ledger (`inventory_movements`), including the stock added by received purchases | The ledger is immutable by design. Stock that arrived stays, but the purchase that explains it is gone. |
| `audit_logs` rows written by the purchasing and restock events                                                                         | Not touched by the script. See "Remaining audit_logs entries".                                          |
| `purchase_orders` and `po_items` rows from before the migrations (id, shop, status, product, expected and received quantities)         | The tables stay; only the added columns are dropped.                                                    |
| Enum values `ordered` and `cancelled` on `po_status`                                                                                   | PostgreSQL cannot remove enum values. They are harmless and unused after rollback.                      |

## Reversible (structure only)

These are code and permissions. Re-applying the migrations recreates them. (Re-applying
on a database that still has the leftover enum values has not been tested.)

- All new functions, triggers and the invoice lifecycle trigger.
- The new RLS policies, the new grants, and the CHECK constraints.
- The old policies and grants are restored exactly as they were.

## Irreversible data loss

Restoring the structure does **not** bring any of this back. Export first.

| Data                                                                                                                        | What happens                                                                                                                                                                                | Where it came from  |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| **Preferred supplier** per product (`supplier_products.is_preferred`)                                                       | Table dropped. Which supplier you preferred is gone.                                                                                                                                        | restock workflow    |
| **Supplier cost history** (`supplier_products`: which supplier sells which product, last cost, last cost date)              | Table dropped. Previous-cost suggestions have nothing to show afterwards.                                                                                                                   | restock workflow    |
| **Target stock** (`products.target_stock`, legacy product-level value)                                                      | Column dropped. Suggested quantities stop working.                                                                                                                                          | restock workflow    |
| **Per-location / per-size stock targets** (`stock_targets`)                                                                 | Table dropped. The values copied from `products.target_stock` by `20261203140000` exist only in the legacy column, which is dropped as well, so after rollback no target survives anywhere. | restock corrections |
| **Invoice references, invoice dates, invoice attachment paths** (`purchase_orders.invoice_*`)                               | Columns dropped.                                                                                                                                                                            | restock workflow    |
| **Invoice status** (`NOT_ISSUED` / `PENDING` / `RECEIVED` / `LOST`)                                                         | Column dropped. A lost invoice can no longer be told from one not yet issued.                                                                                                               | invoice lifecycle   |
| **Batch links** (`purchase_orders.batch_id`)                                                                                | Column dropped. Which purchases were saved together in one restock is gone.                                                                                                                 | restock workflow    |
| Purchase supplier, location, dates, notes, subtotal, discount, tax, other charges, **grand total**, creator, cancelled time | Columns dropped. A leftover legacy `purchase_orders` row keeps only its old fields, so **you can no longer see what any purchase cost in total or who it was from**.                        | earlier migrations  |
| **Suppliers**, **supplier payments**, **purchase receipts and receipt lines**                                               | Tables dropped. Payment history and the balance owed to each supplier are gone, and the duplicate-payment and duplicate-receipt protection goes with them.                                  | earlier migrations  |
| **Average cost per location** (`inventory_costs`)                                                                           | Table dropped for **all** products, not only restocked ones. Stock valuation by average cost is gone.                                                                                       | earlier migrations  |
| Line `discount`, `line_total`, `variant_id` and `cost_source` (previous / new / unknown)                                    | Columns dropped. A purchase line no longer says which size it was for.                                                                                                                      | earlier migrations  |

### Unknown costs become zero

Lines whose cost was "not known yet" are stored as NULL (never 0). The old column was
`NOT NULL DEFAULT 0`, so the rollback has to write **0** into every such line
(`UPDATE public.po_items SET unit_cost = 0 WHERE unit_cost IS NULL`). After rollback a
zero cost means "unknown", and cannot be told apart from a genuinely free item. Do not
use costs after a rollback for valuation or profit.

The script drops the unknown-cost CHECK constraints first. Without that step the
`UPDATE` itself fails; this was found by the data test and fixed.

### Cost precision is reduced

Unit costs are stored with up to **4** decimals and are converted back to **2**
(`numeric(12,4)` to `numeric(12,2)`), rounding half away from zero. Example: `12.3456`
becomes `12.35`. A positive cost below `0.005` becomes `0.00`. The exact value cannot be
recovered, because `line_total` is dropped too.

### Remaining audit_logs entries

The audit rows are **not** deleted:

- Events: `PURCHASE_CREATED`, `PURCHASE_UPDATED`, `PURCHASE_CONFIRMED`, `PURCHASE_RECEIVED`,
  `PURCHASE_SUPPLIER_CHANGED`, `PURCHASE_INVOICE_CHANGED`, `PURCHASE_INVOICE_STATUS_CHANGED`,
  `PURCHASE_COST_SET` and similar.
- They keep pointing at purchase ids that no longer exist (orphan references).
- Their payloads still contain supplier ids, unit costs, quantities and invoice
  references. Rollback therefore **does not erase** that information. If you need it
  erased (for example for a data-removal request), that is a separate, deliberate step.
- This is also the only remaining record of who created, confirmed or received a purchase
  after a rollback.

## Verification

`tests/db/supplierPurchasingRollback.db.test.ts` runs the script on the full chain and checks:

1. grants, policies, constraints, columns, tables, functions and triggers equal the state
   before `20261203090000`;
2. with real data in place: stock and movements are unchanged, `audit_logs` rows remain,
   unknown costs become `0.00`, `12.3456` becomes `12.35`, and the restock tables and
   columns are gone.

It uses PGlite, not the real project, so real-project ACLs, extensions and ownership are
not covered.
