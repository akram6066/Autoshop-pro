/**
 * The shared, PURE classification of a recovery command's database error
 * (lib/sync/recoveryProtocol.ts). The server uses it to return STABLE codes;
 * the client uses the same constants to decide what an owner may do next.
 * The codes are part of the protocol between the two: changing one is a
 * breaking change, so they are pinned here.
 */
import { describe, expect, it } from "vitest";
import {
  PERMANENT_RECOVERY_CODES,
  RECOVERY_ERROR_CODES,
  RECOVERY_REFUSAL_CODES,
  IDEMPOTENCY_MISMATCH_DETAIL,
  SYNC_CONFLICT_DETAIL,
  classifyRecoveryDbError,
  isRecoveryConflict,
} from "@/lib/sync/recoveryProtocol";

describe("the protocol's constants are stable", () => {
  it("pins every code and the DETAIL marker", () => {
    expect(RECOVERY_ERROR_CODES).toEqual({
      conflict: "idempotency_conflict",
      duplicateKey: "duplicate_key",
      rejected: "rejected",
      // 20261205100000: same id / key, same creator, DIFFERENT request
      mismatch: "idempotency_mismatch",
    });
    expect(SYNC_CONFLICT_DETAIL).toBe("sync_conflict");
    expect(IDEMPOTENCY_MISMATCH_DETAIL).toBe("idempotency_mismatch");
    expect([...RECOVERY_REFUSAL_CODES]).toEqual([
      "recovery_not_authorized",
      "recovery_not_supported",
      "recovery_invalid",
    ]);
  });

  it("a conflict is NEVER in the re-approvable (permanent) set", () => {
    expect(PERMANENT_RECOVERY_CODES).not.toContain(
      RECOVERY_ERROR_CODES.conflict,
    );
    // a mismatch is terminal as well: re-approving the same payload can only repeat the answer
    expect(PERMANENT_RECOVERY_CODES).not.toContain(
      RECOVERY_ERROR_CODES.mismatch,
    );
    expect([...PERMANENT_RECOVERY_CODES].sort()).toEqual(
      [
        "duplicate_key",
        "rejected",
        "not_authorized",
        "recovery_not_authorized",
        "recovery_not_supported",
        "recovery_invalid",
      ].sort(),
    );
  });
});

describe("classifyRecoveryDbError", () => {
  const c = (code: string, message = "", details?: string | null) =>
    classifyRecoveryDbError({ code, message, details });

  it("23505 + DETAIL 'sync_conflict' is the terminal conflict, whatever the message", () => {
    expect(c("23505", "anything", "sync_conflict")).toBe(
      "idempotency_conflict",
    );
    expect(c("23505", "", "sync_conflict")).toBe("idempotency_conflict");
  });

  it("the sale item id conflict record_sale raises is the terminal conflict", () => {
    expect(
      c(
        "23505",
        "Sync conflict: this sale item id is already used by another sale. The sale was not recorded.",
        "sync_conflict",
      ),
    ).toBe("idempotency_conflict");
  });

  it("the 'Sync conflict:' prefix counts ONLY as a fallback, and only with 23505", () => {
    expect(c("23505", "Sync conflict: this sale id is already used")).toBe(
      "idempotency_conflict",
    );
    expect(c("23505", "  sync conflict: lower case, padded")).toBe(
      "idempotency_conflict",
    );
    // the prefix on any other SQLSTATE is not a conflict
    expect(c("P0001", "Sync conflict: pretending")).toBe("rejected");
    expect(c("XX000", "Sync conflict: pretending")).toBeUndefined();
  });

  it("any other 23505 is a duplicate_key (not terminal: it may be a same-creator race)", () => {
    expect(
      c(
        "23505",
        'duplicate key value violates unique constraint "sale_items_pkey"',
      ),
    ).toBe("duplicate_key");
    expect(c("23505", "x", "Key (id)=(1) already exists.")).toBe(
      "duplicate_key",
    );
    expect(c("23505", "x", null)).toBe("duplicate_key");
  });

  it.each([
    "P0001",
    "P0002",
    "22023",
    "22P02",
    "22003",
    "23502",
    "23503",
    "23514",
  ])("%s is a rejection", (code) => {
    expect(c(code, "whatever")).toBe("rejected");
  });

  it.each([
    "42501", // authorization: its own code, handled elsewhere
    "40P01",
    "40001",
    "57014",
    "08006",
    "53300",
    "XX000",
    "42P01",
    "",
  ])("%s gets no code", (code) => {
    expect(c(code, "x")).toBeUndefined();
  });

  it("copes with a missing code, details or message", () => {
    expect(classifyRecoveryDbError({})).toBeUndefined();
    expect(
      classifyRecoveryDbError({ code: null, message: null }),
    ).toBeUndefined();
    expect(classifyRecoveryDbError({ code: "23505" })).toBe("duplicate_key");
  });
});

describe("isRecoveryConflict (the message-only fallback)", () => {
  it("matches the prefix only", () => {
    expect(isRecoveryConflict("Sync conflict: x")).toBe(true);
    expect(isRecoveryConflict("  Sync conflict: x")).toBe(true);
    expect(isRecoveryConflict("There was a Sync conflict: x")).toBe(false);
    expect(isRecoveryConflict("This already exists.")).toBe(false);
    expect(isRecoveryConflict(undefined)).toBe(false);
    expect(isRecoveryConflict("")).toBe(false);
  });
});
