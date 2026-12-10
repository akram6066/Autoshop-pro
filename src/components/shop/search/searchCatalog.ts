import type { Product, ProductVariant, ShopWithRole } from "@/types/app";
import {
  matchProduct,
  searchTerms,
  productRelevance,
} from "@/lib/products/productSearch";

/** Everything searchable for one shop. */
export interface ShopCatalog {
  shop: ShopWithRole;
  isActive: boolean;
  products: Product[];
  variantsByProduct: Map<string, ProductVariant[]>;
  /** room id → room name */
  roomMap: Record<string, string>;
}

export interface SearchHit {
  catalog: ShopCatalog;
  product: Product;
  /** Variants to display (all of them when the product itself matched). */
  variants: ProductVariant[];
  hasVariants: boolean;
}

export function groupVariants(
  variants: ProductVariant[],
): Map<string, ProductVariant[]> {
  const map = new Map<string, ProductVariant[]>();
  for (const v of variants) {
    const arr = map.get(v.product_id);
    if (arr) arr.push(v);
    else map.set(v.product_id, [v]);
  }
  return map;
}

/**
 * Every whitespace-separated term must match somewhere in the product
 * (name / category / SKU) or one of its variants (size / SKU), so
 * "michelin 205/55" narrows instead of returning nothing. Strict unless `opts.fuzzy`
 * (one typo per word) is set; use {@link searchCatalogs} to get the fallback and ranking.
 */
export function searchCatalog(
  catalog: ShopCatalog,
  query: string,
  opts: { fuzzy?: boolean } = {},
): SearchHit[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];

  const hits: SearchHit[] = [];
  for (const product of catalog.products) {
    const variants = catalog.variantsByProduct.get(product.id) ?? [];
    const hasVariants = variants.length > 0;
    const { matches, productMatches, matchingVariants } = matchProduct(
      terms,
      product,
      variants,
      "",
      opts,
    );
    if (!matches) continue;

    // The product itself matched (e.g. by name): show all its sizes; otherwise only the sizes that matched.
    hits.push({
      catalog,
      product,
      variants: hasVariants
        ? productMatches
          ? variants
          : matchingVariants
        : [],
      hasVariants,
    });
  }
  return hits;
}

/**
 * Searches every shop at once. Exact matches only; if no shop has any, one typo per word is
 * tolerated everywhere. The closest matches come first across ALL shops (ties keep the order
 * of `catalogs`, so the active shop stays ahead).
 */
export function searchCatalogs(
  catalogs: readonly ShopCatalog[],
  query: string,
): SearchHit[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const strict = catalogs.flatMap((c) => searchCatalog(c, query));
  const found =
    strict.length > 0
      ? strict
      : catalogs.flatMap((c) => searchCatalog(c, query, { fuzzy: true }));
  return found
    .map((hit, index) => ({
      hit,
      index,
      score: productRelevance(terms, hit.product),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.hit);
}
