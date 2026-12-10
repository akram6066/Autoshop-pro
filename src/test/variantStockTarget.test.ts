// @vitest-environment node
/**
 * resolveVariantStockTarget: a total-quantity edit of a size may only target a
 * location when that is unambiguous; otherwise the card must not apply it (the
 * movement RPC would put it in the product's primary room).
 */
import { describe, expect, it } from "vitest";
import {
  resolveVariantStockTarget,
  STOCK_LOCATIONS_HINT,
} from "@/lib/inventory/variantStockTarget";

const PROD = "p1";
const VAR = "v1";
const R1 = { id: "r1", name: "Front" };
const R2 = { id: "r2", name: "Back" };
const R3 = { id: "r3", name: "Yard" };
const lvl = (
  room_id: string,
  quantity: number,
  variant_id: string | null = VAR,
  product_id = PROD,
) => ({
  product_id,
  variant_id,
  room_id,
  quantity,
});
const resolve = (
  over: Partial<Parameters<typeof resolveVariantStockTarget>[0]>,
) =>
  resolveVariantStockTarget({
    variantId: VAR,
    productId: PROD,
    variantQuantity: 0,
    levels: [],
    rooms: [R1],
    ...over,
  });

describe("loading", () => {
  it("is loading until both the levels and the rooms are known", () => {
    expect(resolve({ levels: undefined })).toEqual({ status: "loading" });
    expect(resolve({ rooms: undefined })).toEqual({ status: "loading" });
  });
});

describe("one stocked location", () => {
  it("targets that location explicitly, even in a shop with several rooms", () => {
    expect(
      resolve({
        variantQuantity: 7,
        levels: [lvl("r2", 7)],
        rooms: [R1, R2, R3],
      }),
    ).toEqual({
      status: "ready",
      roomId: "r2",
      roomName: "Back",
    });
  });

  it("ignores zero-quantity rows of the same size", () => {
    expect(
      resolve({
        variantQuantity: 7,
        levels: [lvl("r2", 7), lvl("r1", 0)],
        rooms: [R1, R2],
      }),
    ).toMatchObject({
      status: "ready",
      roomId: "r2",
    });
  });

  it("ignores other sizes and other products at the same location", () => {
    const levels = [
      lvl("r1", 4),
      lvl("r2", 9, "other-variant"),
      lvl("r3", 5, VAR, "other-product"),
    ];
    expect(
      resolve({ variantQuantity: 4, levels, rooms: [R1, R2, R3] }),
    ).toMatchObject({ status: "ready", roomId: "r1" });
  });

  it("is ambiguous when that one location does not account for the whole total", () => {
    const r = resolve({
      variantQuantity: 10,
      levels: [lvl("r1", 6)],
      rooms: [R1],
    });
    expect(r.status).toBe("ambiguous");
  });
});

describe("several stocked locations", () => {
  it("is ambiguous and points to the per-location adjustment", () => {
    const r = resolve({
      variantQuantity: 9,
      levels: [lvl("r1", 4), lvl("r2", 5)],
      rooms: [R1, R2],
    });
    expect(r).toMatchObject({ status: "ambiguous" });
    expect((r as { reason: string }).reason).toContain("2 locations");
    expect((r as { reason: string }).reason).toContain(STOCK_LOCATIONS_HINT);
  });

  it("never falls back to a primary room: no roomId is ever returned for it", () => {
    const r = resolve({
      variantQuantity: 12,
      levels: [lvl("r1", 4), lvl("r2", 4), lvl("r3", 4)],
      rooms: [R1, R2, R3],
    });
    expect(r).not.toHaveProperty("roomId");
  });
});

describe("no stocked location", () => {
  it("a new size in a one-room shop targets that room", () => {
    expect(resolve({ variantQuantity: 0, levels: [], rooms: [R1] })).toEqual({
      status: "ready",
      roomId: "r1",
      roomName: "Front",
    });
  });

  it("a size with a single zero-quantity row targets that row's room", () => {
    expect(
      resolve({ variantQuantity: 0, levels: [lvl("r2", 0)], rooms: [R1, R2] }),
    ).toMatchObject({ status: "ready", roomId: "r2" });
  });

  it("a new size in a shop with several rooms is ambiguous (which room receives it?)", () => {
    const r = resolve({ variantQuantity: 0, levels: [], rooms: [R1, R2] });
    expect(r.status).toBe("ambiguous");
    expect((r as { reason: string }).reason).toContain("2 locations");
  });

  it("a size tracked (at zero) in several rooms is ambiguous", () => {
    expect(
      resolve({
        variantQuantity: 0,
        levels: [lvl("r1", 0), lvl("r2", 0)],
        rooms: [R1, R2],
      }).status,
    ).toBe("ambiguous");
  });

  it("a shop with no locations has nowhere to point: the movement carries no location (legacy shops)", () => {
    expect(resolve({ variantQuantity: 0, levels: [], rooms: [] })).toEqual({
      status: "ready",
      roomId: null,
      roomName: null,
    });
  });

  it("a total with no location holding it is ambiguous (inconsistent records), never defaulted", () => {
    const r = resolve({ variantQuantity: 5, levels: [], rooms: [R1] });
    expect(r.status).toBe("ambiguous");
    expect((r as { reason: string }).reason).toContain("no location holds it");
  });
});
