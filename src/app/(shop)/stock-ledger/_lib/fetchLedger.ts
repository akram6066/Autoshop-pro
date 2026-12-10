import { createClient } from "@/lib/supabase/client";
import type {
  InventoryMovement,
  InventoryMovementType,
  ProductVariant,
} from "@/types/app";
import { typesForGroup, type LedgerGroup } from "./ledgerFilters";
import { matchProduct, searchTerms } from "@/lib/products/productSearch";
import { withFuzzyFallback } from "@/lib/search/smartSearch";

export const LEDGER_PAGE_SIZE = 50;

export interface LedgerQuery {
  shopId: string;
  group: LedgerGroup;
  /** ISO bounds, inclusive. */
  from?: string;
  to?: string;
  roomId?: string;
  userId?: string;
  search?: string;
  offset: number;
  roomNames: Record<string, string>;
  teamNames: Record<string, string>;
}

export interface LedgerPage {
  rows: InventoryMovement[];
  hasMore: boolean;
  /** True when a product search matched nothing (so no movement can match). */
  noSearchMatch: boolean;
}

const COLUMNS =
  "id, shop_id, product_id, variant_id, movement_type, quantity, quantity_before, quantity_after, from_location_id, to_location_id, reference_id, reference_type, performed_by, created_at, reason, metadata, idempotency_key";

/** One page of the shop-wide stock ledger (newest first). Read-only. */
export async function fetchLedgerPage(q: LedgerQuery): Promise<LedgerPage> {
  const supabase = createClient();

  // Product search runs first and narrows the ledger to the matching products. It is the same
  // smart matcher as POS and Inventory (name, size, SKU, category in any order), so the shop's
  // products are fetched with their sizes and matched here.
  let productIds: string[] | null = null;
  const terms = searchTerms(q.search ?? "");
  if (terms.length > 0) {
    type Row = {
      id: string;
      name: string;
      sku: string | null;
      category: string | null;
      size: string | null;
      product_variants: { size: string; sku: string | null }[] | null;
    };
    // The API returns at most 1000 rows per request, so page through the shop's products
    // (stable order) instead of silently missing the ones past the first page.
    const PAGE = 1000;
    const rows: Row[] = [];
    for (let from = 0; from < 10 * PAGE; from += PAGE) {
      const { data, error } = await supabase
        .from("products")
        .select("id, name, sku, category, size, product_variants(size, sku)")
        .eq("shop_id", q.shopId)
        .order("id")
        .range(from, from + PAGE - 1);
      if (error) throw error;
      const page = (data ?? []) as unknown as Row[];
      rows.push(...page);
      if (page.length < PAGE) break;
    }
    const matched = withFuzzyFallback(rows, true, (p, opts) => {
      const variants = (p.product_variants ?? []).map((v) => ({
        size: v.size,
        sku: v.sku,
      })) as unknown as ProductVariant[];
      return matchProduct(
        terms,
        {
          name: p.name,
          sku: p.sku ?? "",
          category: p.category ?? "",
          size: p.size ?? "",
        },
        variants,
        "",
        opts,
      ).matches;
    });
    productIds = matched.slice(0, 200).map((p) => p.id);
    if (productIds.length === 0) {
      return { rows: [], hasMore: false, noSearchMatch: true };
    }
  }

  let query = supabase
    .from("inventory_movements")
    .select(COLUMNS)
    .eq("shop_id", q.shopId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    // One extra row tells us whether another page exists.
    .range(q.offset, q.offset + LEDGER_PAGE_SIZE);

  const types = typesForGroup(q.group);
  if (types) query = query.in("movement_type", types);
  if (q.from) query = query.gte("created_at", q.from);
  if (q.to) query = query.lte("created_at", q.to);
  if (q.userId) query = query.eq("performed_by", q.userId);
  if (q.roomId) {
    query = query.or(
      `from_location_id.eq.${q.roomId},to_location_id.eq.${q.roomId}`,
    );
  }
  if (productIds) query = query.in("product_id", productIds);

  const { data, error } = await query;
  if (error) throw error;

  const raw = data ?? [];
  const hasMore = raw.length > LEDGER_PAGE_SIZE;
  const page = raw.slice(0, LEDGER_PAGE_SIZE);

  const pIds = [
    ...new Set(page.map((m) => m.product_id).filter((v): v is string => !!v)),
  ];
  const vIds = [
    ...new Set(page.map((m) => m.variant_id).filter((v): v is string => !!v)),
  ];

  const [productsRes, variantsRes] = await Promise.all([
    pIds.length > 0
      ? supabase.from("products").select("id, name, sku").in("id", pIds)
      : Promise.resolve({ data: [], error: null }),
    vIds.length > 0
      ? supabase.from("product_variants").select("id, size").in("id", vIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const products = new Map(
    (productsRes.data ?? []).map((p) => [p.id, p] as const),
  );
  const variants = new Map(
    (variantsRes.data ?? []).map((v) => [v.id, v.size] as const),
  );

  const rows: InventoryMovement[] = page.map((m) => {
    const product = m.product_id ? products.get(m.product_id) : undefined;
    return {
      ...m,
      movement_type: m.movement_type as InventoryMovementType,
      metadata: (m.metadata ?? {}) as Record<string, unknown>,
      product_name: product?.name ?? "Deleted product",
      sku: product?.sku || undefined,
      variant_size: m.variant_id ? variants.get(m.variant_id) : undefined,
      performed_by_name: m.performed_by
        ? (q.teamNames[m.performed_by] ?? "Staff")
        : undefined,
      from_location_name: m.from_location_id
        ? q.roomNames[m.from_location_id]
        : undefined,
      to_location_name: m.to_location_id
        ? q.roomNames[m.to_location_id]
        : undefined,
    };
  });

  return { rows, hasMore, noSearchMatch: false };
}
