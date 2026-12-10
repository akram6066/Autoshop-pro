/**
 * useCart.add: adding another unit of a line must not silently undo the
 * cashier's manual sale price (or drop its reason); a never-overridden line
 * keeps following the catalog price. Staff may sell above or below catalog.
 */
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

vi.mock("@/lib/monitoring/sentry", () => ({ captureException: vi.fn() }));

import { useCart } from "@/hooks/useCart";
import type { Product } from "@/types/app";

const product = (price: number, id = "p1"): Product =>
  ({
    id,
    shop_id: "s1",
    name: "Tyre",
    sku: "T",
    category: "tyre",
    quantity: 10,
    min_stock: 1,
    price,
    size: null,
    room_id: "r1",
    is_archived: false,
    updated_at: "",
  }) as unknown as Product;

describe("useCart.add keeps manual overrides", () => {
  it("override below catalog survives adding the same product again (price, reason, quantity)", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.add(product(1000)));
    const key = result.current.items[0].cartKey;
    act(() => result.current.overridePrice(key, 800, "regular customer"));
    act(() => result.current.add(product(1000)));
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).toMatchObject({
      unit_price: 800,
      overrideReason: "regular customer",
      quantity: 2,
    });
    expect(result.current.total).toBe(1600);
  });

  it("override above catalog survives too (markup)", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.add(product(1000)));
    act(() =>
      result.current.overridePrice(
        result.current.items[0].cartKey,
        1300,
        "express fitting",
      ),
    );
    act(() => result.current.add(product(1000)));
    expect(result.current.items[0]).toMatchObject({
      unit_price: 1300,
      overrideReason: "express fitting",
      quantity: 2,
    });
  });

  it("KES 0 product priced by staff keeps that price on the next add (no silent fall back to 0)", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.add(product(0)));
    act(() =>
      result.current.overridePrice(
        result.current.items[0].cartKey,
        500,
        "price agreed with customer",
      ),
    );
    act(() => result.current.add(product(0)));
    expect(result.current.items[0]).toMatchObject({
      unit_price: 500,
      quantity: 2,
    });
    expect(result.current.total).toBe(1000);
  });

  it("a never-overridden line follows the current catalog price", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.add(product(1000)));
    act(() => result.current.add(product(1200)));
    expect(result.current.items[0]).toMatchObject({
      unit_price: 1200,
      quantity: 2,
    });
  });

  it("an override can still be changed afterwards, and other lines are untouched", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.add(product(1000, "p1")));
    act(() => result.current.add(product(500, "p2")));
    act(() =>
      result.current.overridePrice(result.current.items[0].cartKey, 900, "a"),
    );
    act(() =>
      result.current.overridePrice(result.current.items[0].cartKey, 950, "b"),
    );
    act(() => result.current.add(product(1000, "p1")));
    expect(result.current.items[0]).toMatchObject({
      unit_price: 950,
      overrideReason: "b",
    });
    expect(result.current.items[1]).toMatchObject({ unit_price: 500 });
  });
});
