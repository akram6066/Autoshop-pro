/**
 * 20261125100000 must change record_sale, record_customer_payment and
 * process_customer_return ONLY by what its header documents. Each new body is
 * compared with the body it replaces (the latest prior definition):
 *
 *   * everything between "[sales-integrity:begin]" and "[sales-integrity:end]" is
 *     the documented addition and is removed before comparing;
 *   * what remains may differ from the old body only by the explicit allow-lists
 *     below (a few declarations, the status line, the sale-line SELECT);
 *   * so every authorization, ownership, locking, idempotency, stock, ledger and
 *     credit statement of the old body is still present, unchanged.
 *
 * Pure file comparison (no database). Run with: npm run test:db
 */
import { describe, expect, it } from "vitest";
import { readMigration } from "./harness";

const NEW = readMigration(
  "20261125100000_sales_financial_integrity.sql",
).sql.replace(/\r\n/g, "\n");
const SALE_PRIOR = readMigration(
  "20261117120000_sale_item_id_conflict.sql",
).sql.replace(/\r\n/g, "\n");
const SYNC_PRIOR = readMigration(
  "20261113170000_scope_sync_idempotency_to_creator.sql",
).sql.replace(/\r\n/g, "\n");

function fn(src: string, name: string, end: RegExp): string {
  const start = src.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const rest = src.slice(start);
  const m = end.exec(rest);
  if (!m) throw new Error(`${name} end not found`);
  return rest.slice(0, m.index + m[0].length);
}

const norm = (line: string) => line.trim().replace(/\s+/g, " ");
const code = (text: string) =>
  text
    .split("\n")
    .map(norm)
    .filter((l) => l !== "" && !l.startsWith("--"));

function withoutMarkedBlocks(text: string): string {
  return text.replace(
    / *-- \[sales-integrity:begin\][\s\S]*?-- \[sales-integrity:end\]\n/g,
    "",
  );
}

function diff(oldText: string, newText: string) {
  const o = code(oldText);
  const n = code(withoutMarkedBlocks(newText));
  const oc = new Map<string, number>();
  const nc = new Map<string, number>();
  for (const l of o) oc.set(l, (oc.get(l) ?? 0) + 1);
  for (const l of n) nc.set(l, (nc.get(l) ?? 0) + 1);
  const removed: string[] = [];
  const added: string[] = [];
  for (const [l, c] of oc)
    for (let i = 0; i < c - (nc.get(l) ?? 0); i++) removed.push(l);
  for (const [l, c] of nc)
    for (let i = 0; i < c - (oc.get(l) ?? 0); i++) added.push(l);
  return { removed: removed.sort(), added: added.sort() };
}

const PLPGSQL_END = /\n\$\$;/;
const CP_END = /SET search_path = public, pg_temp;/;

describe("record_sale", () => {
  const oldFn = fn(SALE_PRIOR, "record_sale", PLPGSQL_END);
  const newFn = fn(NEW, "record_sale", PLPGSQL_END);

  it("differs from the 20261117120000 body only by the declarations, the marked block and the status line", () => {
    const d = diff(oldFn, newFn);
    expect(d.removed).toEqual(["COALESCE(p_sale->>'status', 'completed'),"]);
    expect(d.added).toEqual(
      [
        "'completed', -- never a client-supplied status (a voided sale is only made by void_sale)",
        "v_bad_items integer;",
        "v_delivery_fee numeric;",
        "v_items_total numeric;",
      ].sort(),
    );
  });

  it("the validation block sits after the idempotency checks and the customer check, before the sale insert", () => {
    const i = newFn.indexOf("Idempotency check 2");
    const c = newFn.indexOf("Customer does not belong to this shop");
    const v = newFn.indexOf("[sales-integrity:begin]");
    const ins = newFn.indexOf("INSERT INTO public.sales (");
    expect(i).toBeGreaterThan(0);
    expect(i).toBeLessThan(c);
    expect(c).toBeLessThan(v);
    expect(v).toBeLessThan(ins);
  });

  it("keeps SECURITY DEFINER, the search_path and the signature", () => {
    expect(newFn).toMatch(
      /RETURNS uuid\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = public\s+AS \$\$/,
    );
    expect(newFn).toMatch(/p_sale\s+jsonb,\s+p_items jsonb/);
  });

  it("does not restrict prices: no comparison of unit_price with the catalog price", () => {
    const block = newFn.slice(
      newFn.indexOf("[sales-integrity:begin]"),
      newFn.indexOf("[sales-integrity:end]"),
    );
    expect(block).not.toMatch(/products\b/);
    expect(block).not.toMatch(/original_price/);
  });
});

describe("record_customer_payment", () => {
  const oldFn = fn(SYNC_PRIOR, "record_customer_payment", CP_END);
  const newFn = fn(NEW, "record_customer_payment", CP_END);

  it("differs from the 20261113170000 body only by the marked amount check", () => {
    const d = diff(oldFn, newFn);
    expect(d.removed).toEqual([]);
    expect(d.added).toEqual([]);
    expect(newFn).toMatch(/Invalid payment: the amount must be greater than 0/);
  });

  it("the balance update is still balance = balance + amount in one function (debt first, excess = credit)", () => {
    expect(newFn).toContain("SET balance = balance + v_amount,");
  });

  it("the amount check comes after the replay check", () => {
    expect(newFn.indexOf("C) Idempotency Check")).toBeLessThan(
      newFn.indexOf("Invalid payment"),
    );
  });
});

describe("process_customer_return", () => {
  const oldFn = fn(SYNC_PRIOR, "process_customer_return", PLPGSQL_END);
  const newFn = fn(NEW, "process_customer_return", PLPGSQL_END);

  it("differs from the 20261113170000 body only by the declarations, the two SELECTs and the marked blocks", () => {
    const d = diff(oldFn, newFn);
    expect(d.removed).toEqual(
      [
        "SELECT sale_id, product_id, variant_id, quantity, returned_quantity",
        "INTO v_si_sale_id, v_si_product_id, v_si_variant_id, v_si_quantity, v_si_returned",
        "SELECT status INTO v_sale_status",
      ].sort(),
    );
    expect(d.added).toEqual(
      [
        "SELECT sale_id, product_id, variant_id, quantity, returned_quantity, unit_price",
        "INTO v_si_sale_id, v_si_product_id, v_si_variant_id, v_si_quantity, v_si_returned, v_si_unit_price",
        "v_si_unit_price numeric;",
        "SELECT status, customer_id INTO v_sale_status, v_sale_customer_id",
        "v_sale_customer_id uuid;",
      ].sort(),
    );
  });

  it("the refund derivation sits after the returnable-quantity check and before the stock locks", () => {
    const q = newFn.indexOf("units are still returnable");
    const v = newFn.indexOf(
      "The refund is derived from the ORIGINAL sale line",
    );
    const lock3 = newFn.indexOf("Lock 3: the product");
    expect(q).toBeLessThan(v);
    expect(v).toBeLessThan(lock3);
  });

  it("the credit statement is untouched; the customer is derived from the sale before any lock or write", () => {
    expect(newFn).toContain("SET balance = balance + v_refund_amount");
    const derive = newFn.indexOf("v_customer_id := v_sale_customer_id;");
    expect(derive).toBeGreaterThan(newFn.indexOf("this sale has been voided"));
    expect(derive).toBeLessThan(newFn.indexOf("Lock 2: the sale line"));
    expect(derive).toBeLessThan(
      newFn.indexOf("INSERT INTO public.customer_returns"),
    );
  });
});

describe("the migration", () => {
  it("is wrapped in one transaction and does not touch grants, tables or void_sale", () => {
    expect(NEW).toMatch(/^BEGIN;$/m);
    expect(NEW).toMatch(/^COMMIT;\s*$/m);
    expect(NEW).not.toMatch(
      /\bGRANT\b|\bREVOKE\b|ALTER TABLE|CREATE TABLE|DROP /i,
    );
    expect(NEW).not.toMatch(/FUNCTION public\.void_sale/);
  });
});
