import { createClient } from "@/lib/supabase/client";
import { costEntryProblem } from "./costCell";

export { costEntryProblem };

/**
 * Optional cost price helpers. An empty / blank / invalid entry means
 * "cost unknown" (null), never zero.
 */
export function parseOptionalCost(
  raw: string | null | undefined,
): number | null {
  const t = (raw ?? "").trim();
  if (t === "") return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

export interface OpeningCost {
  productId: string;
  variantId?: string | null;
  cost: number | null;
}

/**
 * Saves the cost typed on the product form against the product's location.
 * Entries with no cost are skipped (nothing is written, so cost stays unknown).
 * Returns how many could not be saved (e.g. offline): the product itself is
 * already saved, so the caller shows a warning rather than failing the save.
 */
export async function saveOpeningCosts(
  shopId: string,
  roomId: string,
  items: OpeningCost[],
): Promise<{ saved: number; failed: number }> {
  const supabase = createClient();
  let saved = 0;
  let failed = 0;
  for (const it of items) {
    if (it.cost === null) continue;
    try {
      // New RPC (20261203100000): not in the generated types yet.
      const { error } = await (
        supabase as unknown as {
          rpc(
            fn: string,
            args: Record<string, unknown>,
          ): PromiseLike<{ error: unknown }>;
        }
      ).rpc("set_inventory_cost", {
        p_shop_id: shopId,
        p_room_id: roomId,
        p_product_id: it.productId,
        p_variant_id: it.variantId ?? null,
        p_cost: it.cost,
      });
      if (error) failed++;
      else saved++;
    } catch {
      failed++;
    }
  }
  return { saved, failed };
}

/**
 * For stock added to an EXISTING product (duplicate restock): records the typed
 * cost only where no cost is known yet, and NEVER overwrites an existing average
 * (that is only changed by purchases or an explicit edit on the product page).
 * kept = how many typed costs were ignored because a cost already existed.
 */
export async function saveCostsIfUnknown(
  shopId: string,
  roomId: string,
  items: OpeningCost[],
): Promise<{ saved: number; kept: number; failed: number }> {
  const supabase = createClient();
  let saved = 0;
  let kept = 0;
  let failed = 0;
  for (const it of items) {
    if (it.cost === null) continue;
    try {
      const { data, error } = await (
        supabase as unknown as {
          rpc(
            fn: string,
            args: Record<string, unknown>,
          ): PromiseLike<{ data: unknown; error: unknown }>;
        }
      ).rpc("set_inventory_cost_if_unknown", {
        p_shop_id: shopId,
        p_room_id: roomId,
        p_product_id: it.productId,
        p_variant_id: it.variantId ?? null,
        p_cost: it.cost,
      });
      if (error) failed++;
      else if (data === true) saved++;
      else kept++;
    } catch {
      failed++;
    }
  }
  return { saved, kept, failed };
}
