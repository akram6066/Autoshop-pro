/**
 * Who may set a product price (client side of manage_product's database rule,
 * 20261124100000_manage_product_owner_only_prices.sql).
 *
 *   owner / platform admin  any price (unchanged)
 *   staff                   may create a product only WITHOUT a price (stored
 *                           as 0; the owner prices it later) and may edit every
 *                           field except the price
 *
 * The database is the authority; this module only keeps the app from sending a
 * price the database will refuse, and repairs queued payloads that already
 * carry one. Pure: no I/O, no store access.
 */

export interface PriceActor {
  /** Role in the shop the write is for. */
  role: string | null | undefined;
  /** profiles.is_admin: a platform admin may price in any shop. */
  isAdmin?: boolean | null;
  /** The owner granted this staff member the "prices and cost prices" permission. */
  granted?: boolean | null;
}

export function canSetPrices(actor: PriceActor): boolean {
  return (
    actor.role === "owner" || actor.isAdmin === true || actor.granted === true
  );
}

/** What a staff-created product is stored at: never invented, always 0. */
export const STAFF_CREATE_PRICE = 0;

/** manage_product INSERT payload for a caller who may not set prices. */
export function withoutStaffPriceOnCreate<T extends { price?: number | null }>(
  product: T,
  canPrice: boolean,
): T {
  return canPrice ? product : { ...product, price: STAFF_CREATE_PRICE };
}

/** manage_product UPDATE changes for a caller who may not set prices. */
export function withoutStaffPriceOnUpdate<T extends { price?: unknown }>(
  changes: T,
  canPrice: boolean,
): T {
  if (canPrice || !("price" in changes)) return changes;
  const { price: _price, ...rest } = changes;
  void _price;
  return rest as T;
}

/** The database's refusal of a staff-supplied price (42501, fixed messages). */
export function isPriceRefusal(
  error:
    | {
        code?: string | null;
        message?: string | null;
      }
    | null
    | undefined,
): boolean {
  return (
    !!error &&
    error.code === "42501" &&
    /^Only owners can (set|change) prices$/.test(error.message ?? "")
  );
}

/**
 * A queued / replayed MANAGE_PRODUCT payload with the staff-supplied price
 * removed: INSERT is created at price 0, UPDATE keeps the stored price. Returns
 * null for operations that carry no price rule (ARCHIVE / RESTORE / DELETE).
 */
export function stripPriceFromManageProduct(
  op: unknown,
  product: Record<string, unknown>,
): Record<string, unknown> | null {
  if (op === "INSERT") return { ...product, price: STAFF_CREATE_PRICE };
  if (op === "UPDATE") {
    const { price: _price, ...rest } = product;
    void _price;
    return rest;
  }
  return null;
}

/**
 * create_product_variants' refusal of a non-owner's size price that differs from
 * its product's price (20261123120000, fixed message, 42501).
 */
export function isVariantPriceRefusal(
  error:
    | {
        code?: string | null;
        message?: string | null;
      }
    | null
    | undefined,
): boolean {
  return (
    !!error &&
    error.code === "42501" &&
    error.message ===
      "Only owners can set a variant price different from the product price"
  );
}

/**
 * A queued CREATE_VARIANTS batch with every size price removed: the database
 * then gives a non-owner's size its product's CURRENT price. Everything else
 * (ids, size, sku, quantity, min_stock) is kept so the replay stays idempotent.
 * Returns null when the batch is not an array of objects (nothing to replay).
 */
export function stripPriceFromVariants(
  variants: unknown,
): Record<string, unknown>[] | null {
  if (!Array.isArray(variants)) return null;
  const out: Record<string, unknown>[] = [];
  for (const v of variants) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    const { price: _price, ...rest } = v as Record<string, unknown>;
    void _price;
    out.push(rest);
  }
  return out;
}
