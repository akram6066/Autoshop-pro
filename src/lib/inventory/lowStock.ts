import type {
  InventoryLevel,
  LowStockProduct,
  Product,
  ProductVariant,
} from "@/types/app";
import {
  searchTerms,
  fieldsMatchAll,
  withFuzzyFallback,
} from "@/lib/search/smartSearch";

export const DASHBOARD_LOW_STOCK_PREVIEW_LIMIT = 5;
export const LOW_STOCK_PAGE_SIZE = 25;

export type LowStockStatusFilter = "all" | "out" | "low";
export type LowStockSortBy = "recent" | "qty-asc" | "deficit-desc" | "name-asc";

export type LowStockVariantRow = Pick<
  ProductVariant,
  "id" | "product_id" | "size" | "sku" | "quantity" | "min_stock" | "created_at"
>;

export type LowStockLevelRow = Pick<
  InventoryLevel,
  "product_id" | "variant_id" | "updated_at"
>;

export function lowStockRowKey(item: LowStockProduct, index?: number): string {
  if (item.rowKey) return item.rowKey;
  const base = `${item.id}:${item.variantId ?? item.sku ?? ""}:${item.name}`;
  return index !== undefined ? `${base}:${index}` : base;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function maxIsoTimestamp(
  ...values: Array<string | null | undefined>
): string | null {
  let bestValue: string | null = null;
  let bestMs = -Infinity;

  for (const val of values) {
    const ms = parseTimestampMs(val);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      bestValue = val as string;
    }
  }

  return bestValue;
}

function buildLevelTimestampMap(
  levels: ReadonlyArray<LowStockLevelRow>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const lvl of levels) {
    const key = `${lvl.product_id}:${lvl.variant_id ?? "simple"}`;
    const merged = maxIsoTimestamp(map.get(key), lvl.updated_at);
    if (merged) {
      map.set(key, merged);
    }
  }
  return map;
}

export function enrichOnlineLowStockItems({
  rpcRows,
  activeProducts,
  variants,
  levels,
  variantsLoaded = true,
}: {
  rpcRows: ReadonlyArray<LowStockProduct>;
  activeProducts: ReadonlyArray<Product>;
  variants: ReadonlyArray<LowStockVariantRow>;
  levels: ReadonlyArray<LowStockLevelRow>;
  variantsLoaded?: boolean;
}): LowStockProduct[] {
  const productById = new Map<string, Product>();
  for (const p of activeProducts) {
    if (!p.is_archived) {
      productById.set(p.id, p);
    }
  }

  const variantsByProduct = new Map<string, LowStockVariantRow[]>();
  for (const v of variants) {
    const list = variantsByProduct.get(v.product_id);
    if (list) {
      list.push(v);
    } else {
      variantsByProduct.set(v.product_id, [v]);
    }
  }

  const levelTimestamps = buildLevelTimestampMap(levels);
  const usedVariantIds = new Set<string>();
  const enriched: LowStockProduct[] = [];

  for (let idx = 0; idx < rpcRows.length; idx++) {
    const row = rpcRows[idx];
    const parent = productById.get(row.id);
    if (!parent) continue;

    const productVariants = variantsByProduct.get(row.id) ?? [];

    if (productVariants.length > 0) {
      let matched = productVariants.find(
        (v) =>
          !usedVariantIds.has(v.id) &&
          `${parent.name} — ${v.size}` === row.name &&
          (v.sku ?? parent.sku) === row.sku &&
          v.quantity === row.quantity &&
          v.min_stock === row.min_stock,
      );

      if (!matched) {
        matched = productVariants.find(
          (v) =>
            !usedVariantIds.has(v.id) &&
            `${parent.name} — ${v.size}` === row.name,
        );
      }

      if (matched) {
        usedVariantIds.add(matched.id);
      }

      const levelUpdatedForVariant = matched
        ? levelTimestamps.get(`${row.id}:${matched.id}`)
        : null;
      const updatedAt = maxIsoTimestamp(
        levelUpdatedForVariant,
        matched?.created_at,
        parent.updated_at,
      );

      enriched.push({
        ...row,
        room_id: row.room_id ?? parent.room_id ?? null,
        hasVariants: true,
        variantId: matched?.id ?? null,
        baseName: parent.name,
        size: matched?.size ?? row.size ?? null,
        rowKey: matched
          ? `${row.id}:${matched.id}`
          : `${row.id}:unmatched:${idx}`,
        updatedAt,
      });
    } else {
      const levelUpdatedForSimple = levelTimestamps.get(`${row.id}:simple`);
      const updatedAt = maxIsoTimestamp(
        levelUpdatedForSimple,
        parent.updated_at,
      );

      enriched.push({
        ...row,
        room_id: row.room_id ?? parent.room_id ?? null,
        hasVariants: variantsLoaded ? false : row.name !== parent.name,
        variantId: null,
        baseName: parent.name,
        size: parent.size,
        rowKey: variantsLoaded
          ? `${row.id}:simple`
          : `${row.id}:${row.sku}:${row.name}:${idx}`,
        updatedAt,
      });
    }
  }

  return enriched;
}

export function buildLocalLowStockItems({
  products,
  variants,
  levels,
}: {
  products: ReadonlyArray<Product>;
  variants: ReadonlyArray<LowStockVariantRow>;
  levels: ReadonlyArray<LowStockLevelRow>;
}): LowStockProduct[] {
  const variantsByProduct = new Map<string, LowStockVariantRow[]>();
  for (const v of variants) {
    const list = variantsByProduct.get(v.product_id);
    if (list) {
      list.push(v);
    } else {
      variantsByProduct.set(v.product_id, [v]);
    }
  }

  const levelTimestamps = buildLevelTimestampMap(levels);
  const items: LowStockProduct[] = [];

  for (const p of products) {
    if (p.is_archived) continue;

    const pVariants = variantsByProduct.get(p.id) ?? [];

    if (pVariants.length > 0) {
      for (const v of pVariants) {
        if (v.quantity <= v.min_stock) {
          const levelUpdatedForVariant = levelTimestamps.get(`${p.id}:${v.id}`);
          items.push({
            id: p.id,
            name: `${p.name} — ${v.size}`,
            sku: v.sku ?? p.sku,
            size: v.size,
            quantity: v.quantity,
            min_stock: v.min_stock,
            room_id: p.room_id ?? null,
            category: p.category,
            rowKey: `${p.id}:${v.id}`,
            baseName: p.name,
            variantId: v.id,
            hasVariants: true,
            updatedAt: maxIsoTimestamp(
              levelUpdatedForVariant,
              v.created_at,
              p.updated_at,
            ),
          });
        }
      }
    } else if (p.quantity <= p.min_stock) {
      const levelUpdatedForSimple = levelTimestamps.get(`${p.id}:simple`);
      items.push({
        id: p.id,
        name: p.name,
        sku: p.sku,
        size: p.size,
        quantity: p.quantity,
        min_stock: p.min_stock,
        room_id: p.room_id ?? null,
        category: p.category,
        rowKey: `${p.id}:simple`,
        baseName: p.name,
        variantId: null,
        hasVariants: false,
        updatedAt: maxIsoTimestamp(levelUpdatedForSimple, p.updated_at),
      });
    }
  }

  return items.sort(
    (a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name),
  );
}

function compareUpdatedDesc(a: LowStockProduct, b: LowStockProduct): number {
  const aMs = parseTimestampMs(a.updatedAt);
  const bMs = parseTimestampMs(b.updatedAt);

  if (aMs !== null && bMs !== null) {
    if (bMs !== aMs) return bMs - aMs;
  } else if (aMs !== null) {
    return -1;
  } else if (bMs !== null) {
    return 1;
  }

  return 0;
}

export function sortLowStockItems(
  items: ReadonlyArray<LowStockProduct>,
  sortBy: LowStockSortBy,
): LowStockProduct[] {
  return [...items].sort((a, b) => {
    if (sortBy === "recent") {
      return (
        compareUpdatedDesc(a, b) ||
        a.quantity - b.quantity ||
        a.name.localeCompare(b.name)
      );
    }

    if (sortBy === "qty-asc") {
      return (
        a.quantity - b.quantity ||
        compareUpdatedDesc(a, b) ||
        a.name.localeCompare(b.name)
      );
    }

    if (sortBy === "deficit-desc") {
      const aDeficit = a.min_stock - a.quantity;
      const bDeficit = b.min_stock - b.quantity;
      return (
        bDeficit - aDeficit ||
        a.quantity - b.quantity ||
        a.name.localeCompare(b.name)
      );
    }

    return a.name.localeCompare(b.name) || a.quantity - b.quantity;
  });
}

export function getDashboardLowStockPreview(
  items: ReadonlyArray<LowStockProduct>,
  limit = DASHBOARD_LOW_STOCK_PREVIEW_LIMIT,
): LowStockProduct[] {
  if (limit <= 0) return [];
  return sortLowStockItems(items, "recent").slice(0, limit);
}

export function filterLowStockItems(
  items: ReadonlyArray<LowStockProduct>,
  {
    search = "",
    status = "all",
    roomId = "all",
    category = "all",
    roomMap,
  }: {
    search?: string;
    status?: LowStockStatusFilter;
    roomId?: string;
    category?: string;
    roomMap?: ReadonlyMap<string, string>;
  },
): LowStockProduct[] {
  const terms = searchTerms(search);

  const byFilters = items.filter((item) => {
    if (status === "out" && item.quantity > 0) return false;
    if (status === "low" && item.quantity <= 0) return false;
    if (roomId !== "all" && item.room_id !== roomId) return false;
    if (category !== "all" && item.category !== category) return false;
    return true;
  });
  if (terms.length === 0) return byFilters;

  // Name, size, SKU, category and location in any combination (every word must match);
  // one typo is tolerated only when nothing matches exactly.
  return withFuzzyFallback(byFilters, true, (item, opts) => {
    const roomName =
      item.room_id && roomMap ? roomMap.get(item.room_id) : undefined;
    return fieldsMatchAll(
      terms,
      [item.name, item.baseName, item.sku, item.size, item.category, roomName],
      opts,
    );
  });
}

export function countLowStockBreakdown(items: ReadonlyArray<LowStockProduct>): {
  total: number;
  outOfStock: number;
  runningLow: number;
} {
  let outOfStock = 0;
  for (const item of items) {
    if (item.quantity <= 0) outOfStock++;
  }
  return {
    total: items.length,
    outOfStock,
    runningLow: items.length - outOfStock,
  };
}

/** Stable selection key (independent of page/index): product + variant + location. */
export function lowStockSelectKey(item: {
  id: string;
  variantId?: string | null;
  room_id: string | null;
}): string {
  return `${item.id}:${item.variantId ?? ""}:${item.room_id ?? ""}`;
}
