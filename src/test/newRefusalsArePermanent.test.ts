import { describe, expect, it } from "vitest";
import { isDeterministicBusinessError } from "@/lib/sync/syncProtocol";

/**
 * Every refusal the inventory-consistency rules raise must be classified as a
 * PERMANENT business error by the offline queue: the entry then fails on its
 * FIRST attempt and shows in the sync panel with the reason, instead of being
 * retried five times (and, for MANAGE_PRODUCT / CREATE_VARIANTS / the stock
 * movements, never succeeding). The messages are the database's own, verbatim
 * (20261130150000, 160000, 170000 and 180000).
 */
const REFUSALS = [
  // record_inventory_movement
  "Choose a location for this movement: this item has no default location and no stock location yet",
  "Choose a location for this movement: this item has stock in more than one location",
  "Choose which size to adjust: this product has sizes, so stock is changed on a size, not on the product",
  "Insufficient stock in chosen location (available: 2, requested: 5)",
  // manage_product INSERT (queued MANAGE_PRODUCT)
  "Choose a location for this product: stock needs a location",
  "Invalid product: quantity cannot be negative",
  // create_product_variants (queued CREATE_VARIANTS)
  "Choose a location for this product: its sizes cannot hold stock until the product has a location",
  // shared
  "Location does not belong to this shop",
  "Invalid movement_type: SALE is recorded by the system and cannot be created here",
];

describe("the new inventory refusals are permanent failures for the offline queue", () => {
  it.each(REFUSALS)("%s", (message) => {
    expect(isDeterministicBusinessError(message)).toBe(true);
  });

  it("a transient infrastructure error is still NOT permanent (the queue keeps retrying those)", () => {
    expect(
      isDeterministicBusinessError(
        "canceling statement due to statement timeout",
      ),
    ).toBe(false);
    expect(isDeterministicBusinessError("fetch failed")).toBe(false);
  });
});
