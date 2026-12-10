# Purchasing: monetary precision policy

Defined once in `supabase/migrations/20261203110000_purchasing_hardening.sql`.
Enforced inside PostgreSQL (the UI is only a convenience). Tests:
`tests/db/purchasingHardening.db.test.ts`.

| Value                                                        | Precision                    | Limit              | Out-of-range input           |
| ------------------------------------------------------------ | ---------------------------- | ------------------ | ---------------------------- |
| Unit purchase cost, opening cost                             | 4 decimals (`numeric(14,4)`) | 1,000,000,000      | **rejected** (never rounded) |
| Item discount, header discount, tax, other charges, payments | 2 decimals                   | 999,999,999,999.99 | **rejected**                 |
| Quantity                                                     | whole number                 | 1 .. 1,000,000     | rejected                     |

**Parsing.** Money arrives as text or number and is parsed by `_parse_money`: plain
digits with an optional decimal part only. `NaN`, `Infinity`, `-Infinity`, exponents
(`1e5`), signs, commas, blanks-as-zero and over-long values are rejected with a
specific message. No floating point is used anywhere in the calculation.

**Calculation (all `numeric`, round half away from zero):**

1. item gross = `round(quantity x unit_cost, 2)`
2. item total (`po_items.line_total`, stored) = gross - item discount
3. purchase subtotal = sum of stored item totals
4. grand total = subtotal - header discount + tax + other charges

`CHECK` constraints make a stored mismatch impossible
(`chk_po_items_line_total`, `chk_purchase_orders_reconcile`), and a second set rejects
`NaN` in every money column (a privileged direct write cannot store it either).

**Never silently zero.** A positive unit cost whose item total would round to 0.00
(for example 0.004 x 1) is rejected with a message asking for a larger quantity or
cost. 0.004 x 1000 = 4.00 is accepted. A cost of exactly 0 is a legitimate known zero
(a free item) and is only stored when the user typed 0.

**Inventory cost.** Cost of received stock = stored item total / ordered quantity
(so the line discount is included; header discount, tax and other charges are not
spread), kept at 4 decimals. The weighted average is rounded to 4 decimals. The only
place value can drift is dividing a 2-decimal total by a quantity (100.00 / 3 =
33.3333): less than 0.0001 per unit, and the stored item total stays exact.

**Supplier balances.** sums of 2-decimal values only, so they are exact.
