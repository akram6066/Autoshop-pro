import { describe, it, expect } from "vitest";
import {
  INVENTORY_MOVEMENT_TYPES,
  RECORDABLE_MOVEMENT_TYPES,
  isRecordableMovementType,
  recordInventoryMovementSchema,
} from "@/lib/validations/movements";

/**
 * What a CLIENT may create through record_inventory_movement. Mirrors the
 * database allow-list in 20261130140000_harden_record_inventory_movement.sql:
 * the stock-adjustment modal (and the size-variant card, and the legacy
 * record_stock_movement wrapper) only ever send these. The system-owned types
 * are written by record_sale / void_sale / transfer_stock / the product trigger
 * and are refused from a client.
 */
const SYSTEM_OWNED = [
  "SALE",
  "SALE_VOID",
  "TRANSFER_OUT",
  "TRANSFER_IN",
  "INITIAL_STOCK",
];

const valid = (movement_type: string) => ({
  shop_id: crypto.randomUUID(),
  product_id: crypto.randomUUID(),
  movement_type,
  quantity: 3,
});

describe("recordable movement types", () => {
  it("are exactly the eight types the adjustment UI and the offline queue send", () => {
    expect([...RECORDABLE_MOVEMENT_TYPES].sort()).toEqual(
      [
        "ADJUSTMENT_IN",
        "ADJUSTMENT_OUT",
        "DAMAGE",
        "FOUND",
        "LOSS",
        "RECEIVE",
        "RESTOCK",
        "RETURN",
      ].sort(),
    );
  });

  it("are a strict subset of the types the ledger can display", () => {
    for (const t of RECORDABLE_MOVEMENT_TYPES) {
      expect(INVENTORY_MOVEMENT_TYPES).toContain(t);
    }
    // every other displayable type is system-owned
    const rest = INVENTORY_MOVEMENT_TYPES.filter(
      (t) => !(RECORDABLE_MOVEMENT_TYPES as readonly string[]).includes(t),
    );
    expect([...rest].sort()).toEqual([...SYSTEM_OWNED].sort());
  });

  it.each([...RECORDABLE_MOVEMENT_TYPES])(
    "the input schema accepts %s",
    (t) => {
      expect(recordInventoryMovementSchema.safeParse(valid(t)).success).toBe(
        true,
      );
      expect(isRecordableMovementType(t)).toBe(true);
    },
  );

  it.each(SYSTEM_OWNED)(
    "the input schema refuses the system-owned type %s",
    (t) => {
      expect(recordInventoryMovementSchema.safeParse(valid(t)).success).toBe(
        false,
      );
      expect(isRecordableMovementType(t)).toBe(false);
    },
  );

  it("isRecordableMovementType is safe for missing and unknown values", () => {
    expect(isRecordableMovementType(undefined)).toBe(false);
    expect(isRecordableMovementType(null)).toBe(false);
    expect(isRecordableMovementType("")).toBe(false);
    expect(isRecordableMovementType("DELETE")).toBe(false);
  });
});
