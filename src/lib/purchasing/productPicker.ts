/**
 * Pure logic for the purchase-line product picker (no React, no I/O), so the matching and
 * duplicate rules are unit-tested on their own.
 *
 * A product WITH sizes is offered as one option per size ("Tyre X, 205/55R16"), so picking an
 * option sets product_id AND variant_id in one step. A product without sizes is one option.
 */

import {
  searchTerms,
  textMatchesAll,
  withFuzzyFallback,
  sortByRelevance,
} from "@/lib/search/smartSearch";

export interface PickerProduct {
  id: string;
  name: string;
  sku: string | null;
  category: string | null;
  size: string | null;
  is_archived?: boolean | null;
}

export interface PickerVariant {
  id: string;
  product_id: string;
  size: string;
  sku: string | null;
}

export interface PickerOption {
  /** Unique: `${productId}|${variantId or ""}`. */
  key: string;
  productId: string;
  variantId: string;
  /** Main text, e.g. "Bridgestone Turanza". */
  name: string;
  /** Secondary text, e.g. "205/55R16 · SKU-123". */
  detail: string;
  archived: boolean;
  /** Lower-cased text every search term is matched against. */
  haystack: string;
  /** Lower-cased, trimmed SKU this option answers to ("" if none). A size without its own SKU uses the product's. */
  skuKey: string;
  /** Normalised product name and size, for exact matching by name. */
  nameKey: string;
  sizeKey: string;
}

export const optionKey = (
  productId: string,
  variantId: string | null | undefined,
): string => `${productId}|${variantId ?? ""}`;

const lc = (s: string | null | undefined) => (s ?? "").toLowerCase();
/** Lower-case, collapse spaces: "Michelin  Pilot " === "michelin pilot". */
export const normText = (s: string | null | undefined): string =>
  lc(s).trim().replace(/\s+/g, " ");

export function buildPickerOptions(
  products: readonly PickerProduct[],
  variants: readonly PickerVariant[],
): PickerOption[] {
  const byProduct = new Map<string, PickerVariant[]>();
  for (const v of variants) {
    const arr = byProduct.get(v.product_id);
    if (arr) arr.push(v);
    else byProduct.set(v.product_id, [v]);
  }

  const out: PickerOption[] = [];
  for (const p of products) {
    const archived = !!p.is_archived;
    const sizes = byProduct.get(p.id) ?? [];
    if (sizes.length > 0) {
      for (const v of sizes) {
        const sku = v.sku ?? p.sku;
        out.push({
          key: optionKey(p.id, v.id),
          productId: p.id,
          variantId: v.id,
          name: p.name,
          detail: [v.size, sku].filter(Boolean).join(" · "),
          archived,
          haystack: `${lc(p.name)} ${lc(p.category)} ${lc(v.size)} ${lc(sku)}`,
          skuKey: lc(sku).trim(),
          nameKey: normText(p.name),
          sizeKey: normText(v.size),
        });
      }
    } else {
      out.push({
        key: optionKey(p.id, null),
        productId: p.id,
        variantId: "",
        name: p.name,
        detail: [p.size, p.sku].filter(Boolean).join(" · "),
        archived,
        haystack: `${lc(p.name)} ${lc(p.category)} ${lc(p.size)} ${lc(p.sku)}`,
        skuKey: lc(p.sku).trim(),
        nameKey: normText(p.name),
        sizeKey: normText(p.size),
      });
    }
  }
  return out;
}

/**
 * Every whitespace-separated term must appear somewhere in the option, so "michelin 205/55"
 * narrows instead of returning nothing. Archived products are never offered, except the one
 * already chosen on this line (`keepKey`), so editing an old purchase still shows its product.
 */
export function filterPickerOptions(
  options: readonly PickerOption[],
  query: string,
  opts: { limit?: number; keepKey?: string } = {},
): PickerOption[] {
  const limit = opts.limit ?? 20;
  const terms = searchTerms(query);
  const offered = options.filter((o) => !o.archived || o.key === opts.keepKey);
  if (terms.length === 0) return offered.slice(0, limit);
  // Exact matches first (any word order, sizes ignoring punctuation); one typo is tolerated only
  // when nothing matches exactly. The closest matches come first.
  const found = withFuzzyFallback(offered, true, (o, m) =>
    textMatchesAll(terms, o.haystack, m),
  );
  return sortByRelevance(found, terms, (o) => `${o.name} ${o.detail}`).slice(
    0,
    limit,
  );
}

/** The first OTHER line (1-based number) that already has this product + size, or null. */
export function findDuplicateLine(
  lines: ReadonlyArray<{ key: string; product_id: string; variant_id: string }>,
  productId: string,
  variantId: string | null | undefined,
  exceptLineKey: string,
): number | null {
  const want = optionKey(productId, variantId);
  for (const [i, l] of lines.entries()) {
    if (l.key === exceptLineKey || !l.product_id) continue;
    if (optionKey(l.product_id, l.variant_id) === want) return i + 1;
  }
  return null;
}

/** The first pair of lines with the same product + size (for the save-time check), or null. */
export function findAnyDuplicate(
  lines: ReadonlyArray<{ key: string; product_id: string; variant_id: string }>,
): { first: number; second: number } | null {
  const seen = new Map<string, number>();
  for (const [i, l] of lines.entries()) {
    if (!l.product_id) continue;
    const k = optionKey(l.product_id, l.variant_id);
    const prev = seen.get(k);
    if (prev !== undefined) return { first: prev, second: i + 1 };
    seen.set(k, i + 1);
  }
  return null;
}
