/**
 * One product-search matcher for POS, Inventory and the global search bar.
 *
 * Type any mix of name, size, SKU, category or location, in any order. Every word you type
 * must match somewhere, so "michelin 205/55" narrows instead of returning nothing, and
 * "205" or "pilot sport" alone works too. Size punctuation is ignored as a fallback, so
 * "205 55 16" and "20555r16" both find "205/55R16".
 */
import type { Product, ProductVariant } from "@/types/app";
import {
  fold,
  searchTerms,
  textMatchesAll,
  relevance,
  type MatchOptions,
} from "@/lib/search/smartSearch";

// Re-exported so existing imports keep working. The matching rules live in smartSearch.
export { searchTerms };
const lower = fold;
const hasAll = (hay: string, terms: string[], opts: MatchOptions) =>
  textMatchesAll(terms, hay, opts);

export interface ProductSearchResult {
  matches: boolean;
  /** The product's own name/category/SKU already satisfy the whole query (without needing a size). */
  productMatches: boolean;
  /** Variants (sizes) that satisfy the whole query together with the product; may be empty. */
  matchingVariants: ProductVariant[];
}

/**
 * `extra` is anything else the caller wants searchable on the product line (e.g. the room /
 * location name). An empty query matches everything. `opts.fuzzy` allows one typo per word and
 * is meant as a fallback when the strict search finds nothing.
 */
export function matchProduct(
  terms: string[],
  product: Pick<Product, "name" | "sku" | "category" | "size">,
  variants: ProductVariant[] = [],
  extra = "",
  opts: MatchOptions = {},
): ProductSearchResult {
  if (terms.length === 0)
    return { matches: true, productMatches: true, matchingVariants: [] };

  const hasVariants = variants.length > 0;
  // A product with sizes is identified by its sizes' SKUs, not its own.
  const productHay = [
    lower(product.name),
    lower(product.category),
    hasVariants ? "" : lower(product.sku),
    hasVariants ? "" : lower(product.size),
    lower(extra),
  ].join(" ");

  const productMatches = hasAll(productHay, terms, opts);
  const matchingVariants = hasVariants
    ? variants.filter((v) =>
        hasAll(`${productHay} ${lower(v.size)} ${lower(v.sku)}`, terms, opts),
      )
    : [];

  return {
    matches: productMatches || matchingVariants.length > 0,
    productMatches,
    matchingVariants,
  };
}

/** How well a product answers the query (higher is better); used only to order matches. */
export function productRelevance(
  terms: string[],
  product: Pick<Product, "name" | "sku" | "size">,
): number {
  return relevance(
    terms,
    `${product.name} ${product.size ?? ""} ${product.sku ?? ""}`,
  );
}
