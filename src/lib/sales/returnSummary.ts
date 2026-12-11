export interface ReturnLike {
  sale_item_id: string | null;
  quantity: number;
  refund_amount: number;
}

export interface ReturnSummary {
  /** Units returned per sale line id. */
  returnedByItem: Map<string, number>;
  /** Money refunded across every return on the sale. */
  refunded: number;
  status: "none" | "partial" | "full";
}

/** Original lines stay untouched; this only derives what came back. */
export function summarizeReturns(
  items: { id: string; quantity: number }[],
  returns: ReturnLike[],
): ReturnSummary {
  const returnedByItem = new Map<string, number>();
  let refunded = 0;
  for (const r of returns) {
    refunded += r.refund_amount;
    if (r.sale_item_id) {
      returnedByItem.set(
        r.sale_item_id,
        (returnedByItem.get(r.sale_item_id) ?? 0) + r.quantity,
      );
    }
  }
  const anyReturned = returns.length > 0;
  const allReturned =
    items.length > 0 &&
    items.every((i) => (returnedByItem.get(i.id) ?? 0) >= i.quantity);
  return {
    returnedByItem,
    refunded,
    status: !anyReturned ? "none" : allReturned ? "full" : "partial",
  };
}
