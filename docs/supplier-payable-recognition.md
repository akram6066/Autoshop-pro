# Supplier payable recognition: current rule, alternatives, decision needed

**Status: DOCUMENT ONLY. No supplier balance logic was changed in Phase 5.** The current
rule below is exactly what the database does today. Nothing here is approved policy until
the owner / accountant decides in "Questions for approval".

## 1. The six measures

These are different numbers. Today the system stores or derives only some of them.

| Measure                                    | Meaning                                                                                                                     | Today                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **PO value**                               | What was ordered: sum of ordered quantity x unit cost, plus discount / tax / other charges (`purchase_orders.grand_total`). | Stored. Unknown-cost lines are NULL, so the total is a lower bound.                 |
| **Goods received value**                   | Value of what has physically arrived: received quantity x cost.                                                             | **Not stored or reported.** Derivable from `po_items.qty_received` and `unit_cost`. |
| **Supplier invoice value**                 | What the supplier's invoice says. May differ from the PO.                                                                   | **Not stored.** Only the reference, date and status (`invoice_*`) exist.            |
| **Amount paid**                            | Sum of recorded payments (`supplier_payments`).                                                                             | Stored.                                                                             |
| **Outstanding supplier payable**           | What we owe now.                                                                                                            | Derived by `get_supplier_summaries` (rule below).                                   |
| **Goods received not yet invoiced (GRNI)** | Goods that arrived but whose invoice has not (yet) been seen.                                                               | **Not tracked.**                                                                    |

## 2. Current rule (unchanged)

- A purchase becomes a liability **only when its status is `partial` or `received`**.
- When it is, the liability is the **whole `grand_total`**, not the received portion.
- `draft`, `ordered` and `cancelled` purchases are not liabilities.
- Payments are capped; the cap also counts `ordered` purchases (you may prepay an order).
- A purchase is no longer receivable while a `draft` (Phase 5 change; this does not
  touch the balance, it only stops drafts reaching `partial` / `received`).
- Invoice status is **not** an input to the balance.

Worked example (scenario D from the audit): order 10 units at 500.00 = 5000.00; receive 4.
Today the supplier is shown as owed 5000.00 after the first partial receipt, although goods
worth 2000.00 arrived.

## 3. Invoice status must not decide liability

Statuses: `NOT_ISSUED`, `PENDING`, `RECEIVED`, `LOST`.

A missing, pending or lost invoice is **not** proof that nothing is owed. Goods that arrived
create an obligation (commercially and often legally) whether or not the paper exists.
Under any option below, `NOT_ISSUED` / `PENDING` / `LOST` may change a _label_
(for example "received, not yet invoiced") but must not zero the amount owed.

## 4. Options

|                                                  | Rule                                                                                                                  | Pros                                                                       | Cons                                                                                                                               |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **A. Current**                                   | Whole PO value once any goods arrive.                                                                                 | Simple, conservative (never understates debt), already shipped and tested. | Overstates the debt on a partial receipt; may block or distort payments and overpayment checks.                                    |
| **B. Received-value accrual**                    | Owed = value of goods received so far (from receipts), less discounts pro-rated.                                      | Matches what actually arrived; correct for partial deliveries.             | Needs a rule for discount / tax / other charges per receipt; unknown-cost lines have no value yet; summaries become receipt-based. |
| **C. Invoice-based**                             | Owed = supplier invoice value once RECEIVED.                                                                          | Matches the supplier's own statement.                                      | Invoice value is not stored; goods received without an invoice would show **no** liability, which is wrong (section 3).            |
| **D. Hybrid with GRNI** (recommended for review) | Owed = max(received value, invoiced value so far); report GRNI = received value minus invoiced value as its own line. | Never understates; distinguishes the cases the owner asks about.           | Largest change: needs an `invoice_amount` field and UI.                                                                            |

## 5. Affected database functions and screens (if a new rule is approved)

- `get_supplier_summaries(uuid)`: where the balance is computed.
- `record_supplier_payment(jsonb)`: payment cap and overpayment check.
- `save_purchase(jsonb, jsonb)`: overpayment check when a purchase is edited.
- `set_purchase_item_cost(...)`: completing an unknown cost changes `grand_total`, hence the balance.
- `receive_purchase(uuid, uuid, uuid, jsonb)`: the transition to `partial` / `received` is the trigger today.
- Screens: Suppliers list and detail, purchase detail (totals and payments), Dashboard cards if they show the balance.
- Tests that pin the current numbers (`supplierPurchasing`, `purchasingHardening` DB suites) would need new expectations.

## 6. Questions for approval

1. Keep the whole-PO-on-first-receipt rule (A), or move to received-value (B) or hybrid (D)?
2. Should an invoice amount be recorded, and may it differ from the PO value?
3. How are discount, tax and other charges split across partial receipts?
4. Should prepaying an `ordered` purchase stay allowed?
5. Should unknown-cost lines on received goods block payment, or count as zero until costed?
6. Is a GRNI figure wanted on screen?

Nothing will be changed in `get_supplier_summaries` or the payment checks until these are answered.
