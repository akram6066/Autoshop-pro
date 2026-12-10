import { describe, it, expect } from "vitest";
import {
  TRANSFER_REASON_MAX_LENGTH,
  resolveTransferTimestamp,
  toLocalDateTimeInputValue,
  toTransferRpcArgs,
  transferPreviewSchema,
  transferStockPayloadSchema,
  transferStockSchema,
} from "@/lib/validations/transfers";
import { resolveEffectiveTransferAt } from "@/app/(shop)/transfers/_lib/fetchTransfers";

const id = () => crypto.randomUUID();

const valid = () => ({
  transferId: id(),
  sourceProductId: id(),
  variantId: null,
  fromRoomId: id(),
  destShopId: id(),
  destRoomId: id(),
  quantity: 3,
  reason: "Restock display",
  transferDate: "2026-10-04T00:00:00.000Z",
});

describe("transferStockSchema", () => {
  it("accepts a complete transfer", () => {
    expect(transferStockSchema.safeParse(valid()).success).toBe(true);
  });

  it("requires a client UUID as the idempotency key", () => {
    expect(
      transferStockSchema.safeParse({ ...valid(), transferId: "not-a-uuid" })
        .success,
    ).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects quantity %s", (quantity) => {
    expect(
      transferStockSchema.safeParse({ ...valid(), quantity }).success,
    ).toBe(false);
  });

  it("allows primary-location (null fromRoomId) and no variant", () => {
    const r = transferStockSchema.safeParse({
      ...valid(),
      fromRoomId: null,
      variantId: undefined,
    });
    expect(r.success).toBe(true);
  });

  it("caps the reason to the DB limit", () => {
    const tooLong = "x".repeat(TRANSFER_REASON_MAX_LENGTH + 1);
    expect(
      transferStockSchema.safeParse({ ...valid(), reason: tooLong }).success,
    ).toBe(false);
  });
});

describe("toTransferRpcArgs", () => {
  it("maps to RPC args and normalises optional fields to null", () => {
    const input = transferStockSchema.parse({
      ...valid(),
      fromRoomId: undefined,
      variantId: undefined,
      reason: undefined,
      transferDate: undefined,
    });
    const args = toTransferRpcArgs(input);
    expect(args.p_transfer_id).toBe(input.transferId);
    expect(args.p_from_room_id).toBeNull();
    expect(args.p_variant_id).toBeNull();
    expect(args.p_reason).toBeNull();
    expect(args.p_transfer_date).toBeNull();
  });

  it("keeps the same idempotency key across an offline queue round-trip", () => {
    const input = transferStockSchema.parse(valid());
    // Queue payloads are persisted as JSON (IndexedDB) and replayed later.
    const replayed = transferStockPayloadSchema.parse(
      JSON.parse(JSON.stringify({ transfer: input })),
    );
    expect(toTransferRpcArgs(replayed.transfer).p_transfer_id).toBe(
      input.transferId,
    );
  });
});

describe("transferPreviewSchema", () => {
  it("validates legacy 6-field preview payloads with safe defaults", () => {
    const ok = {
      available: 4,
      same_shop: false,
      same_location: false,
      dest_product_exists: true,
      dest_variant_exists: false,
      dest_structure_conflict: false,
    };
    const parsed = transferPreviewSchema.safeParse(ok);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.dest_available).toBe(0);
      expect(parsed.data.dest_room_sku_exists).toBe(false);
      expect(parsed.data.dest_room_sku_product_name).toBeNull();
    }
    expect(
      transferPreviewSchema.safeParse({ ...ok, available: -1 }).success,
    ).toBe(false);
    expect(transferPreviewSchema.safeParse({ available: 1 }).success).toBe(
      false,
    );
  });

  it("validates same-shop preview payloads including dest_available and duplicate-SKU info", () => {
    const sameShopPreview = {
      available: 100,
      dest_available: 20,
      same_shop: true,
      same_location: false,
      dest_product_exists: true,
      dest_variant_exists: true,
      dest_structure_conflict: false,
      dest_room_sku_exists: true,
      dest_room_sku_product_name: "Brake Pad Set (Room B Copy)",
    };
    const parsed = transferPreviewSchema.parse(sameShopPreview);
    expect(parsed.available).toBe(100);
    expect(parsed.dest_available).toBe(20);
    expect(parsed.dest_room_sku_exists).toBe(true);
    expect(parsed.dest_room_sku_product_name).toBe(
      "Brake Pad Set (Room B Copy)",
    );
  });
});

describe("transfer date/time formatting and history resolution", () => {
  it("formats local YYYY-MM-DDTHH:mm without UTC day-shift bugs", () => {
    const localLateNight = new Date(2026, 11, 6, 1, 30, 45);
    expect(toLocalDateTimeInputValue(localLateNight)).toBe("2026-12-06T01:30");
  });

  it("uses exact submission timestamp when Date & Time field was not edited", () => {
    const now = new Date("2026-12-06T10:42:18.543Z");
    expect(resolveTransferTimestamp("2026-12-06T13:40", false, now)).toBe(
      "2026-12-06T10:42:18.543Z",
    );
  });

  it("parses edited datetime-local input in local time with exact hours and minutes", () => {
    const now = new Date("2026-12-06T10:42:18.543Z");
    const iso = resolveTransferTimestamp("2026-12-04T15:42", true, now);
    expect(iso).toBe(new Date(2026, 11, 4, 15, 42, 0, 0).toISOString());
  });

  it("nudges an edited timestamp that lands on 00:00:00.000Z by +1ms so it is never treated as legacy date-only", () => {
    const utcMidnightInLocal = toLocalDateTimeInputValue(
      new Date("2026-12-06T00:00:00.000Z"),
    );
    const iso = resolveTransferTimestamp(utcMidnightInLocal, true);
    expect(iso).toBe("2026-12-06T00:00:00.001Z");
  });

  it("resolves legacy 00:00:00Z transfer_date rows to created_at so history shows real HH:MM instead of 03:00", () => {
    expect(
      resolveEffectiveTransferAt(
        "2026-12-06T00:00:00+00:00",
        "2026-12-06T10:27:19.412+00:00",
      ),
    ).toBe("2026-12-06T10:27:19.412+00:00");
  });

  it("preserves backdated calendar day while applying created_at time-of-day for legacy backdated rows", () => {
    const createdAt = "2026-12-06T10:27:19.000Z";
    const ca = new Date(createdAt);
    const resolved = resolveEffectiveTransferAt(
      "2026-12-01T00:00:00.000Z",
      createdAt,
    );
    const d = new Date(resolved);
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(1);
    expect(d.getHours()).toBe(ca.getHours());
    expect(d.getMinutes()).toBe(ca.getMinutes());
  });

  it("keeps explicit non-midnight transfer_date intact (including offline-synced transfers)", () => {
    expect(
      resolveEffectiveTransferAt(
        "2026-12-05T11:05:18.234Z",
        "2026-12-05T16:40:00.000Z",
      ),
    ).toBe("2026-12-05T11:05:18.234Z");
  });
});
