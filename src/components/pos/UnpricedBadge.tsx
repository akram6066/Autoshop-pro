export const UNPRICED_LABEL = "No price set";

/** Marks a KES 0 product / line in the POS (see lib/pos/unpriced). */
export function UnpricedBadge() {
  return (
    <span
      data-testid="unpriced-badge"
      title="An owner has not priced this product yet. Enter the price when you sell it."
      className="text-[10px] px-1.5 py-0.5 rounded font-semibold inline-block"
      style={{
        background: "var(--color-warning-light)",
        color: "var(--color-warning)",
      }}
    >
      {UNPRICED_LABEL}
    </span>
  );
}
