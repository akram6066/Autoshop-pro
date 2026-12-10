/**
 * 20261125110000 must change record_sale ONLY by what its header documents:
 * the delivery check (moved into the marked [delivery-fee] block) and the
 * delivery_fee column in the INSERT. Pure file comparison, no database.
 */
import { describe, expect, it } from "vitest";
import { readMigration } from "./harness";

const NEW = readMigration("20261125110000_sales_delivery_fee.sql").sql.replace(
  /\r\n/g,
  "\n",
);
const OLD = readMigration(
  "20261125100000_sales_financial_integrity.sql",
).sql.replace(/\r\n/g, "\n");

function fn(src: string): string {
  const start = src.indexOf("CREATE OR REPLACE FUNCTION public.record_sale(");
  return src.slice(start, src.indexOf("\n$$;", start) + 4);
}
const code = (t: string) =>
  t
    .split("\n")
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => l && !l.startsWith("--"));
const strip = (t: string) =>
  t.replace(
    / *-- \[(sales-integrity|delivery-fee):begin\][\s\S]*?-- \[\1:end\]\n/g,
    "",
  );
const count = (a: string[]) =>
  a.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());

describe("record_sale in 20261125110000", () => {
  it("differs from the previous body only by the delivery_fee declaration and INSERT", () => {
    // Marked blocks are removed from both sides: the old delivery chain sat
    // inside the sales-integrity block, the new one has its own block.
    const oc = count(code(strip(fn(OLD))));
    const nc = count(code(strip(fn(NEW))));
    const removed = [...oc].flatMap(([l, c]) =>
      Array(Math.max(0, c - (nc.get(l) ?? 0))).fill(l),
    );
    const added = [...nc].flatMap(([l, c]) =>
      Array(Math.max(0, c - (oc.get(l) ?? 0))).fill(l),
    );
    expect(removed).toEqual([
      "delivery_address, customer_id, amount_paid, synced, created_at, idempotency_key, status, invoice_number",
    ]);
    expect(added.sort()).toEqual(
      [
        "delivery_address, delivery_fee, customer_id, amount_paid, synced, created_at, idempotency_key, status, invoice_number",
        "v_delivery_fee,",
      ].sort(),
    );
  });

  it("keeps the sales-integrity marker and is wrapped in one transaction", () => {
    expect(fn(NEW)).toContain("[sales-integrity:begin]");
    expect(fn(NEW)).toContain("[delivery-fee:begin]");
    expect(NEW).toMatch(/\nBEGIN;\n[\s\S]*\nCOMMIT;\n$/);
  });
});
