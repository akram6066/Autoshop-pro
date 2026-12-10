export type OptimisticDelta =
  | {
      kind: "level";
      shopId: string;
      roomId: string;
      productId: string;
      variantId: string | null;
      /** Signed delta applied locally (e.g. -15 on source room, +15 on dest room). */
      delta: number;
    }
  | {
      kind: "product";
      productId: string;
      /** Signed delta applied locally to products.quantity (e.g. -2 on sale). */
      delta: number;
    }
  | {
      kind: "variant";
      variantId: string;
      /** Signed delta applied locally to product_variants.quantity (e.g. -2 on sale). */
      delta: number;
    };

/** Deterministic primary key enforcing 1 row per (room_id, product_id, variant_id) in Dexie. */
export function levelRowKey(
  roomId: string,
  productId: string,
  variantId?: string | null,
): string {
  return `${roomId}:${productId}:${variantId ?? "base"}`;
}
