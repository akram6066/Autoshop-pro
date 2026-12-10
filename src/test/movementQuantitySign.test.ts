import { describe, expect, it } from "vitest";
import { movementDelta, signedMovementQuantity } from "@/lib/db/levelReplay";
import {
  classifyMovementResult,
  isProvenNotRecordedRefusal,
} from "@/lib/sync/movementOutcome";
import type { SyncCommand } from "@/types/app";

// Migration 20261204110000: the server refuses a negative / fractional movement quantity.
// The offline client must therefore never apply such a quantity locally (it used Math.abs).
describe("signedMovementQuantity: the quantity is a positive magnitude, the type gives the direction", () => {
  it("inbound types add, outbound types remove", () => {
    expect(signedMovementQuantity("RESTOCK", 5)).toBe(5);
    expect(signedMovementQuantity("RECEIVE", "3")).toBe(3);
    expect(signedMovementQuantity("ADJUSTMENT_OUT", 4)).toBe(-4);
    expect(signedMovementQuantity("damage", 2)).toBe(-2);
    expect(signedMovementQuantity("LOSS", 1)).toBe(-1);
  });

  it.each([
    [-5],
    [0],
    [2.5],
    ["abc"],
    [NaN],
    [Infinity],
    [null],
    [undefined],
    [-0.5],
  ])("%s is nothing to apply (0), for any type", (q) => {
    for (const t of ["RESTOCK", "ADJUSTMENT_OUT", "LOSS", undefined]) {
      expect(signedMovementQuantity(t, q)).toBe(0);
    }
  });

  it("movementDelta agrees for a RECORD_INVENTORY_MOVEMENT entry", () => {
    const cmd = {
      command: "RECORD_INVENTORY_MOVEMENT",
    } as unknown as SyncCommand;
    expect(
      movementDelta(cmd, { movement_type: "RESTOCK", quantity: -50 }),
    ).toBe(0);
    expect(movementDelta(cmd, { movement_type: "RESTOCK", quantity: 50 })).toBe(
      50,
    );
    expect(movementDelta(cmd, { movement_type: "LOSS", quantity: 50 })).toBe(
      -50,
    );
  });
});

describe("the new refusal is a PROVEN-not-recorded refusal (payload only, raised after the replay check)", () => {
  const MSG =
    "Invalid movement: quantity must be a whole number greater than 0";
  it("is recognised only in full", () => {
    expect(isProvenNotRecordedRefusal(MSG)).toBe(true);
    expect(isProvenNotRecordedRefusal(`  ${MSG} `)).toBe(true);
    expect(isProvenNotRecordedRefusal(`${MSG} (extra)`)).toBe(false);
    expect(
      isProvenNotRecordedRefusal("Invalid movement: quantity is too large"),
    ).toBe(false);
    expect(
      isProvenNotRecordedRefusal("Movement quantity must be greater than zero"),
    ).toBe(false);
  });
  it("classifies as refused without a code, and stays unknown when a code or exhaustion is present", () => {
    expect(classifyMovementResult({ error: MSG })).toBe("refused");
    expect(classifyMovementResult({ error: MSG, code: "owner_mismatch" })).toBe(
      "unknown",
    );
    expect(classifyMovementResult({ error: MSG }, { exhausted: true })).toBe(
      "unknown",
    );
  });
});
