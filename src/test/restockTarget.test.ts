import { describe, expect, it } from "vitest";
import { restockRoute } from "@/lib/inventory/restockTarget";

describe("restockRoute (inventory list row -> Restock)", () => {
  const sized = "prod-with-sizes";
  const plain = "prod-plain";
  const emptied = "prod-sizes-all-deleted";
  const map = new Map<string, unknown[]>([
    [sized, [{ id: "a" }, { id: "b" }]],
    [emptied, []],
  ]);

  it("a product that has sizes goes to the product page, where the size is chosen", () => {
    expect(restockRoute(sized, map)).toBe("product-page");
    expect(
      restockRoute(sized, new Map([[sized, [{ id: "only-one-size" }]]])),
    ).toBe("product-page");
  });

  it("a product without sizes restocks in the list modal, as before", () => {
    expect(restockRoute(plain, map)).toBe("modal");
    expect(restockRoute(plain, new Map())).toBe("modal");
  });

  it("a product whose sizes were all removed is a plain product again", () => {
    expect(restockRoute(emptied, map)).toBe("modal");
  });
});
