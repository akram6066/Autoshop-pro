import { getDb } from "@/lib/db/instance";
import type { Product, ProductVariant, Sale } from "@/types/app";

const HEX_UUID_PREFIX_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){0,4}$/i;

/**
 * Extracts a normalized UUID prefix from a sales search query only when the
 * user explicitly searches with `#` (matching the `#XXXXXXXX` fallback code)
 * or supplies at least 8 hex characters, preventing short numeric sizes
 * (e.g. "14") from matching arbitrary UUIDs.
 */
function extractIdPrefix(rawQuery: string): string | null {
  if (rawQuery.startsWith("#")) {
    const stripped = rawQuery.replace(/^#+/, "").toLowerCase();
    return stripped.length > 0 ? stripped : null;
  }
  if (HEX_UUID_PREFIX_RE.test(rawQuery)) {
    return rawQuery.toLowerCase();
  }
  return null;
}

/**
 * Filters local IndexedDB sales by invoice number (or `#XXXXXXXX` fallback id)
 * as well as sold item SKU and size (both parent product and variant).
 */
export async function filterLocalSalesBySearch<T extends Sale>(
  sales: T[],
  rawSearch: string,
): Promise<T[]> {
  const trimmed = rawSearch.trim();
  if (!trimmed || sales.length === 0) return sales;

  const needle = trimmed.toLowerCase();
  const idPrefix = extractIdPrefix(trimmed);

  const directMatches = new Set<string>();
  const pendingIds: string[] = [];

  for (const sale of sales) {
    const inv = sale.invoice_number?.toLowerCase();
    const matchesInvoice = inv ? inv.includes(needle) : false;
    const matchesId = idPrefix
      ? sale.id.toLowerCase().startsWith(idPrefix)
      : false;

    if (matchesInvoice || matchesId) {
      directMatches.add(sale.id);
    } else {
      pendingIds.push(sale.id);
    }
  }

  if (pendingIds.length === 0) {
    return sales;
  }

  const db = getDb();
  const saleItemLists = await Promise.all(
    pendingIds.map((saleId) =>
      db.sale_items.where("sale_id").equals(saleId).toArray(),
    ),
  );
  const saleItems = saleItemLists.flat();

  const productIds = Array.from(
    new Set(saleItems.map((item) => item.product_id).filter(Boolean)),
  );
  const variantIds = Array.from(
    new Set(
      saleItems
        .map((item) => item.variant_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );

  const [products, variants] = await Promise.all([
    Promise.all(productIds.map((id) => db.products.get(id))),
    Promise.all(variantIds.map((id) => db.product_variants.get(id))),
  ]);

  const productMap = new Map<string, Product>();
  for (const product of products) {
    if (product) productMap.set(product.id, product);
  }

  const variantMap = new Map<string, ProductVariant>();
  for (const variant of variants) {
    if (variant) variantMap.set(variant.id, variant);
  }

  const itemMatches = new Set<string>();
  for (const item of saleItems) {
    if (itemMatches.has(item.sale_id)) continue;

    const product = productMap.get(item.product_id);
    const variant = item.variant_id
      ? variantMap.get(item.variant_id)
      : undefined;

    const candidates = [
      product?.sku,
      variant?.sku,
      product?.size,
      variant?.size,
    ];

    if (
      candidates.some((value) =>
        value ? value.toLowerCase().includes(needle) : false,
      )
    ) {
      itemMatches.add(item.sale_id);
    }
  }

  return sales.filter(
    (sale) => directMatches.has(sale.id) || itemMatches.has(sale.id),
  );
}
