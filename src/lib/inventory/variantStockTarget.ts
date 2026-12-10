/**
 * Which location a TOTAL quantity edit of one size may be applied to.
 *
 * A size's stock lives in inventory_levels, one row per location. A single
 * "Quantity" box on the size card edits the total, which only means something
 * when the stock sits in exactly one place. record_inventory_movement applies a
 * movement without a location to the PRODUCT's primary room, so for a size that
 * holds stock in several rooms (or none yet, in a shop with several rooms) a
 * total edit would silently move or invent stock in the wrong room. This
 * resolver returns the one room an edit may use, or says why it is ambiguous so
 * the card can send the person to the per-location adjustment instead.
 *
 * Pure: no React, no network (unit-tested in variantStockTarget.test.ts).
 */

export interface TargetLevel {
  product_id: string;
  variant_id: string | null;
  room_id: string;
  quantity: number;
}

export interface TargetRoom {
  id: string;
  name: string;
}

export type VariantStockTarget =
  /** `roomId` is the location to send with the movement; null = the shop has no locations. */
  | { status: "ready"; roomId: string | null; roomName: string | null }
  | { status: "loading" }
  | { status: "ambiguous"; reason: string };

export const STOCK_LOCATIONS_HINT =
  "Use the Stock locations tab to adjust it per location.";

export function resolveVariantStockTarget(input: {
  variantId: string;
  productId: string;
  /** The size's total as shown on the card. */
  variantQuantity: number;
  /** All inventory_levels of the shop; undefined while loading. */
  levels: readonly TargetLevel[] | undefined;
  /** All locations of the shop; undefined while loading. */
  rooms: readonly TargetRoom[] | undefined;
}): VariantStockTarget {
  const { variantId, productId, variantQuantity, levels, rooms } = input;
  if (!levels || !rooms) return { status: "loading" };

  const nameOf = (id: string) => rooms.find((r) => r.id === id)?.name ?? null;
  const rows = levels.filter(
    (l) => l.variant_id === variantId && l.product_id === productId,
  );
  const positive = rows.filter((l) => l.quantity > 0);

  if (positive.length >= 2) {
    return {
      status: "ambiguous",
      reason: `This size has stock in ${positive.length} locations. ${STOCK_LOCATIONS_HINT}`,
    };
  }

  if (positive.length === 1) {
    // The one stocked location must account for the whole total, otherwise the
    // records disagree and a total edit cannot be applied to it safely.
    if (positive[0].quantity !== variantQuantity) {
      return {
        status: "ambiguous",
        reason: `The location stock of this size does not add up to its total. ${STOCK_LOCATIONS_HINT}`,
      };
    }
    return {
      status: "ready",
      roomId: positive[0].room_id,
      roomName: nameOf(positive[0].room_id),
    };
  }

  // No stocked location.
  if (variantQuantity > 0) {
    return {
      status: "ambiguous",
      reason: `This size shows ${variantQuantity} in stock but no location holds it. ${STOCK_LOCATIONS_HINT}`,
    };
  }
  if (rows.length === 1) {
    return {
      status: "ready",
      roomId: rows[0].room_id,
      roomName: nameOf(rows[0].room_id),
    };
  }
  if (rows.length >= 2) {
    return {
      status: "ambiguous",
      reason: `This size is tracked in ${rows.length} locations. ${STOCK_LOCATIONS_HINT}`,
    };
  }
  if (rooms.length === 1) {
    return { status: "ready", roomId: rooms[0].id, roomName: rooms[0].name };
  }
  if (rooms.length === 0) {
    return { status: "ready", roomId: null, roomName: null };
  }
  return {
    status: "ambiguous",
    reason: `Choose which of the ${rooms.length} locations receives the stock. ${STOCK_LOCATIONS_HINT}`,
  };
}
