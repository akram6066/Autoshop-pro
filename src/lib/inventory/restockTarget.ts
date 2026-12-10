/**
 * Where a "Restock" click on an inventory LIST row goes.
 *
 * A product that has sizes (product_variants rows) keeps its stock on its sizes;
 * the database refuses a movement that names no size. The list's RestockModal is
 * product-level and has no size selector, so for such a product the click opens
 * the product page, where the stock-adjustment modal makes the person choose the
 * size. A product without sizes restocks right here, as before.
 *
 * "Has sizes" is the same definition the database uses: product_variants rows.
 * (A "size" typed on a product row of its own is just a separate product.)
 *
 * Pure: no React, no network (unit-tested in restockTarget.test.ts).
 */
export type RestockRoute = "product-page" | "modal";

export function restockRoute(
  productId: string,
  variantsByProduct: ReadonlyMap<string, readonly unknown[]>,
): RestockRoute {
  return (variantsByProduct.get(productId)?.length ?? 0) > 0
    ? "product-page"
    : "modal";
}
