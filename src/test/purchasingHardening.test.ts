import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({}) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { purchasingError } from "@/hooks/usePurchasing";
import {
  costEntryProblem,
  parseOptionalCost,
} from "@/lib/inventory/openingCost";

describe("purchasingError (F-8)", () => {
  const fb = "Could not save.";
  it("shows plain business messages from the RPCs unchanged", () => {
    const m =
      "Payment is more than what is still owed on this purchase (owed: 40.00)";
    expect(purchasingError({ message: m }, fb)).toBe(m);
  });
  it("maps known database errors to friendly text and never leaks them", () => {
    for (const raw of [
      "numeric field overflow",
      'invalid input syntax for type integer: "abc"',
      'duplicate key value violates unique constraint "suppliers_name_idx"',
      'insert or update on table "po_items" violates foreign key constraint "po_items_variant_id_fkey"',
      'new row for relation "purchase_orders" violates check constraint "chk_purchase_orders_reconcile"',
      "permission denied for table suppliers",
      "deadlock detected",
    ]) {
      const out = purchasingError({ message: raw }, fb);
      expect(out, raw).not.toMatch(
        /violates|constraint|relation|po_items|suppliers_|syntax|integer|table|deadlock detected/i,
      );
      expect(out.length).toBeGreaterThan(10);
    }
  });
  it("replaces unknown raw SQL-shaped errors with the fallback", () => {
    expect(
      purchasingError(
        { message: 'column "foo" of relation "bar" does not exist' },
        fb,
      ),
    ).toBe(fb);
    expect(
      purchasingError(
        { message: "function public.save_purchase(jsonb) does not exist" },
        fb,
      ),
    ).toBe(fb);
  });
  it("handles offline and empty errors", () => {
    expect(purchasingError(new TypeError("Failed to fetch"), fb)).toMatch(
      /offline/i,
    );
    expect(purchasingError(null, fb)).toBe(fb);
    expect(purchasingError({}, fb)).toBe(fb);
  });
});

describe("costEntryProblem (F-6)", () => {
  it("blank means unknown, not a problem", () => {
    expect(costEntryProblem("")).toBeNull();
    expect(costEntryProblem("   ")).toBeNull();
    expect(costEntryProblem(undefined)).toBeNull();
  });
  it("accepts plain decimals up to 4 places, including zero", () => {
    for (const v of ["0", "10", "10.5", "0.0001", "999999999"])
      expect(costEntryProblem(v), v).toBeNull();
  });
  it("flags anything typed that would otherwise be silently dropped", () => {
    for (const v of [
      "-1",
      "abc",
      "NaN",
      "Infinity",
      "1e5",
      "1,000",
      "1.00001",
      "2000000000",
      "1.",
      ".5",
    ]) {
      expect(costEntryProblem(v), v).not.toBeNull();
    }
  });
  it("parseOptionalCost keeps blank as null (never zero)", () => {
    expect(parseOptionalCost("")).toBeNull();
    expect(parseOptionalCost("0")).toBe(0);
    expect(parseOptionalCost("12.5")).toBe(12.5);
  });
});
