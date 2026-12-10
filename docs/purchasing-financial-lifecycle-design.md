# Design (NOT implemented): supplier financial lifecycle (F-5)

Status: **proposal, awaiting separate authorization.** Nothing in this document is in
the database or the app. It builds on migrations `20261203100000` and `20261203110000`.

## 0. Problems this solves

1. A partly received purchase can never be closed: the unreceived part stays owed.
2. A wrong payment cannot be corrected.
3. No supplier refund, credit note or goods return.
4. No way to correct an outstanding balance except by inventing payments.

## 1. Principles

- **Append-only money.** `supplier_payments`, receipts and every new financial table
  are never updated or deleted by users (RPC-only, no UPDATE/DELETE grants, a trigger
  rejects UPDATE/DELETE even for service role except the shop-purge path).
- **A correction is a new row** that points at the row it corrects.
- **One reversal per original** (partial unique index), so nothing can be reversed twice.
- **Everything through owner-only SECURITY DEFINER RPCs**, same lock order
  supplier -> purchase -> product, same idempotency (client uuid + server payload hash).
- **Stock and money change together or not at all** (one transaction per operation).

## 2. Balance model (replaces the formula in `get_supplier_summaries`)

```
owed to supplier = Σ liability of purchases
                 - Σ payments  + Σ payment reversals
                 - Σ credit notes applied to the account
                 + Σ refunds received
purchase liability = grand_total of ordered/partial/received purchases, MINUS the
                     value of lines closed short (section 3) and goods returned (section 6)
```

Short-close and returns reduce a purchase's _liability_ through immutable rows, never by
editing `grand_total`.

## 3. Short-shipped purchases: close a partial purchase

New status value `closed` (terminal, like received). RPC `close_purchase(shop, purchase, request_id, reason)`:

- allowed from `partial` only (a fully received one is already final; an untouched one is cancelled instead);
- inserts `purchase_closures(id, purchase_id, closed_by, reason, unreceived_value, payload_hash)`;
  `unreceived_value = Σ (qty_expected - qty_received) x line_total / qty_expected` per line, computed server-side;
- sets status `closed`; liability = grand_total - unreceived_value (header discount/tax/other charges stay as invoiced unless the owner also records a credit note);
- never touches stock; refused if payments would exceed the new liability (the owner must first reverse or record a supplier refund/credit).

## 4. Payment corrections and reversals

New table `supplier_payment_reversals(id, shop_id, payment_id UNIQUE, reversed_by, reversed_at, reason NOT NULL, payload_hash)`.
`UNIQUE(payment_id)` = cannot reverse twice. RPC `reverse_supplier_payment(shop, payment, request_id, reason)`:

- locks supplier, then the payment; refuses if already reversed;
- the original row is untouched; reports show both rows;
- a "wrong amount" correction is **reversal + a new payment** in one RPC call (`correct_supplier_payment`) so there is never a moment with neither.

## 5. Refunds and credit notes

- `supplier_credit_notes(id, shop_id, supplier_id, purchase_id NULL, amount > 0, reason, issued_on, payload_hash)`: reduces what is owed (or becomes a positive credit balance if larger).
  Credit above the balance is allowed and shown as "supplier owes you", usable against future purchases.
- `supplier_refunds(id, shop_id, supplier_id, credit_note_id NULL, amount > 0, method, received_on, ...)`: cash the supplier paid back; reduces a credit balance, never below zero (cap checked under the supplier lock).
- Both: owner-only RPCs, idempotent, immutable, NaN/precision rules from `purchasing-money-policy.md`.

## 6. Returning goods to a supplier

Tables `purchase_returns(id, shop_id, supplier_id, purchase_id, returned_by, reason, payload_hash)` and
`purchase_return_items(return_id, po_item_id, quantity, unit_cost_at_receipt)`.
RPC `return_to_supplier(...)`:

- per item: `quantity <= qty_received - already_returned` (tracked by `SUM(purchase_return_items)`, so a replay or a second return cannot exceed what was received);
- stock leaves through `record_inventory_movement` (type `RETURN_TO_SUPPLIER`, key `purchase_return:<return>:<item>`), which already refuses to take stock below zero, so a return cannot invent stock that was sold;
- value = quantity x the **receipt's** recorded unit cost (the `purchase_receipt_items.unit_cost` already stored), creating an automatic credit note for that value;
- average cost: **unchanged by a return** (documented choice: removing stock at its own receipt cost is not modelled; the average is simply kept, and an owner can reset it with `set_inventory_cost`). A later version may recompute.
- sold-out receipts: returning more than is on hand fails with the normal stock error; nothing is partially applied.

## 7. Correcting outstanding balances

No direct balance edit exists. A balance is corrected only by one of: payment reversal, credit note, refund, short-close, return. Every one is attributable, reasoned and reversible-by-counter-entry.
An optional `supplier_adjustments` table (signed amount, mandatory reason, owner-only) can cover opening balances for suppliers imported with an existing debt; it is also append-only.

## 8. Avoiding double-reversal

- `UNIQUE(payment_id)` on reversals; `UNIQUE(po_item_id, return_id)`; closure `UNIQUE(purchase_id)`.
- Every RPC takes a client request id plus a server payload hash (as in `receive_purchase` after F-7): same id + same payload returns the original; same id + different payload is refused.
- All run under the supplier row lock, so two owners clicking at once serialise.

## 9. Migration plan

One forward migration, wrapped in `BEGIN/COMMIT`, additive only (new tables, new enum value in its own preceding migration, new functions, replaced `get_supplier_summaries`). Existing rows need no backfill because all new tables start empty and the old formula is the new formula when they are empty. Rollback after use = **do not drop**: set the new RPCs' execute grants off and keep the tables (never delete financial history).

## 10. Test cases to write first

1. Close a partial purchase: liability drops by the unreceived value; stock unchanged; closing twice refused; closing `received`/`ordered`/`cancelled` refused.
2. Closing when payments exceed the new liability is refused with a clear message.
3. Reverse a payment: balance returns; reversing again refused; original row byte-identical; reversal of another shop's payment refused.
4. `correct_supplier_payment`: both rows or neither (inject a failure in the second step).
5. Credit note and refund: caps, NaN/negative/3-decimal rejected, replays and mismatching replays.
6. Return: cannot exceed received; cannot exceed on-hand; stock + credit note commit together; second identical return id is a no-op; stock not negative.
7. Balances after every combination equal an independent recomputation from the immutable rows.
8. Tenant isolation, staff denied, anon denied for every new RPC; direct UPDATE/DELETE on every new table fails even for the table owner path used by the app.
9. **Real PostgreSQL**: two sessions racing reverse/reverse, return/sale of the last unit, close/receive.
