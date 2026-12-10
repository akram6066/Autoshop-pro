/**
 * Pure summary of a supplier's purchase history for the top of the supplier page.
 * "Orders" are real orders: drafts (never sent) and cancelled ones are not counted as orders,
 * and are reported separately so the numbers never look inflated.
 */
export interface StatsPurchase {
  status: "draft" | "ordered" | "partial" | "received" | "cancelled";
  purchase_date: string | null;
  created_at: string;
}

export interface OrderStats {
  /** ordered + partial + received */
  orders: number;
  received: number;
  waiting: number; // ordered + partial: still expected
  cancelled: number;
  drafts: number;
  /** ISO dates (YYYY-MM-DD) of the first and last real order, or null when there are none. */
  firstOrder: string | null;
  lastOrder: string | null;
}

const dateOf = (p: StatsPurchase): string =>
  (p.purchase_date ?? p.created_at).slice(0, 10);

export function orderStats(purchases: readonly StatsPurchase[]): OrderStats {
  const real = purchases.filter(
    (p) =>
      p.status === "ordered" ||
      p.status === "partial" ||
      p.status === "received",
  );
  const dates = real.map(dateOf).sort();
  return {
    orders: real.length,
    received: real.filter((p) => p.status === "received").length,
    waiting: real.filter(
      (p) => p.status === "ordered" || p.status === "partial",
    ).length,
    cancelled: purchases.filter((p) => p.status === "cancelled").length,
    drafts: purchases.filter((p) => p.status === "draft").length,
    firstOrder: dates[0] ?? null,
    lastOrder: dates[dates.length - 1] ?? null,
  };
}
