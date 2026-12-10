import { createClient } from "@/lib/supabase/client";

/** Cap per request. Transfers are low-volume; beyond this the user narrows the dates. */
export const TRANSFER_LIMIT = 500;

export interface TransferRow {
  /** transfer id + item id: one row per product moved */
  key: string;
  transferId: string;
  at: string; // ISO transfer_date
  productName: string;
  variantSize: string | null;
  sku: string | null;
  quantity: number;
  fromRoom: string;
  toRoom: string;
  /** Set only for historic cross-shop transfers (now blocked), else null. */
  fromShop: string | null;
  toShop: string | null;
  direction: "move" | "out" | "in";
  by: string;
  reason: string;
}

interface RawTransfer {
  id: string;
  from_shop_id: string;
  to_shop_id: string;
  transfer_date: string;
  created_at: string | null;
  reason: string | null;
  user_id: string;
  from_shop_name: string | null;
  to_shop_name: string | null;
  from_room_name: string | null;
  to_room_name: string | null;
  stock_transfer_items: {
    id: string;
    quantity: number;
    product_name: string | null;
    variant_size: string | null;
    sku: string | null;
  }[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Resolves the display/filter timestamp for a transfer row.
 *
 * Historical transfers submitted from a date-only picker stored `transfer_date`
 * as exact UTC midnight (`YYYY-MM-DDT00:00:00+00:00`), which rendered as `03:00`
 * in `UTC+3` while `created_at` recorded the real `now()` timestamp:
 * - Non-midnight `transfer_date` => return `transfer_date` as-is.
 * - Legacy `00:00:00.000Z` on the same UTC date as `created_at` => return `created_at`.
 * - Legacy `00:00:00.000Z` backdated to an earlier date => keep that chosen
 *   calendar date and attach `created_at`'s local time-of-day.
 */
export function resolveEffectiveTransferAt(
  transferDate: string,
  createdAt?: string | null,
): string {
  if (!createdAt) return transferDate;

  const td = new Date(transferDate);
  const ca = new Date(createdAt);
  if (Number.isNaN(td.getTime()) || Number.isNaN(ca.getTime())) {
    return transferDate;
  }

  const isUtcMidnight =
    td.getUTCHours() === 0 &&
    td.getUTCMinutes() === 0 &&
    td.getUTCSeconds() === 0 &&
    td.getUTCMilliseconds() === 0;

  if (!isUtcMidnight) {
    return transferDate;
  }

  const sameUtcDay =
    td.getUTCFullYear() === ca.getUTCFullYear() &&
    td.getUTCMonth() === ca.getUTCMonth() &&
    td.getUTCDate() === ca.getUTCDate();

  if (sameUtcDay) {
    return createdAt;
  }

  const combined = new Date(
    td.getUTCFullYear(),
    td.getUTCMonth(),
    td.getUTCDate(),
    ca.getHours(),
    ca.getMinutes(),
    ca.getSeconds(),
    ca.getMilliseconds(),
  );
  return combined.toISOString();
}

export interface TransferQuery {
  shopId: string;
  /** ISO bounds, inclusive. */
  from?: string;
  to?: string;
}

export async function fetchTransfers({
  shopId,
  from,
  to,
}: TransferQuery): Promise<{ rows: TransferRow[]; truncated: boolean }> {
  const supabase = createClient();

  const fromMs = from ? new Date(from).getTime() : undefined;
  const toMs = to ? new Date(to).getTime() : undefined;

  let q = supabase
    .from("stock_transfers")
    .select(
      "id, from_shop_id, to_shop_id, transfer_date, created_at, reason, user_id, from_shop_name, to_shop_name, from_room_name, to_room_name, stock_transfer_items(id, quantity, product_name, variant_size, sku)",
    )
    .or(`from_shop_id.eq.${shopId},to_shop_id.eq.${shopId}`)
    .order("transfer_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(TRANSFER_LIMIT);
  // Widen SQL pre-filter by ±1 day so legacy UTC-midnight `transfer_date` rows
  // near timezone day boundaries are fetched, then filter precisely on `at`.
  if (fromMs !== undefined && !Number.isNaN(fromMs)) {
    q = q.gte("transfer_date", new Date(fromMs - DAY_MS).toISOString());
  }
  if (toMs !== undefined && !Number.isNaN(toMs)) {
    q = q.lte("transfer_date", new Date(toMs + DAY_MS).toISOString());
  }

  const { data, error } = await q;
  if (error) throw error;
  const transfers = (data ?? []) as unknown as RawTransfer[];

  const userIds = [...new Set(transfers.map((t) => t.user_id))];
  const names = new Map<string, string>();
  if (userIds.length > 0) {
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, full_name")
      .in("id", userIds);
    for (const p of profiles ?? []) {
      if (p.full_name?.trim()) names.set(p.id, p.full_name.trim());
    }
  }

  const rows: TransferRow[] = [];
  for (const t of transfers) {
    const at = resolveEffectiveTransferAt(t.transfer_date, t.created_at);
    const atMs = new Date(at).getTime();
    if (fromMs !== undefined && !Number.isNaN(fromMs) && atMs < fromMs) {
      continue;
    }
    if (toMs !== undefined && !Number.isNaN(toMs) && atMs > toMs) {
      continue;
    }

    const crossShop = t.from_shop_id !== t.to_shop_id;
    const direction: TransferRow["direction"] = !crossShop
      ? "move"
      : t.from_shop_id === shopId
        ? "out"
        : "in";
    for (const item of t.stock_transfer_items ?? []) {
      rows.push({
        key: `${t.id}:${item.id}`,
        transferId: t.id,
        at,
        productName: item.product_name ?? "Deleted product",
        variantSize: item.variant_size,
        sku: item.sku,
        quantity: item.quantity,
        fromRoom: t.from_room_name ?? "Unknown location",
        toRoom: t.to_room_name ?? "Unknown location",
        fromShop: crossShop ? t.from_shop_name : null,
        toShop: crossShop ? t.to_shop_name : null,
        direction,
        by: names.get(t.user_id) ?? "Staff",
        reason: t.reason?.trim() ?? "",
      });
    }
  }

  rows.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  return { rows, truncated: transfers.length >= TRANSFER_LIMIT };
}
