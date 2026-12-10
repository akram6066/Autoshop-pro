import type { PurchaseStatus } from "@/hooks/usePurchasing";

const LABEL: Record<PurchaseStatus, string> = {
  draft: "Draft",
  ordered: "Ordered",
  partial: "Partly received",
  received: "Received",
  cancelled: "Cancelled",
};
const COLOR: Record<PurchaseStatus, string> = {
  draft: "var(--color-ink-tertiary)",
  ordered: "var(--color-brand-600, var(--color-ink-secondary))",
  partial: "var(--color-warning)",
  received: "var(--color-success)",
  cancelled: "var(--color-danger)",
};

export function statusLabel(s: PurchaseStatus) {
  return LABEL[s] ?? s;
}

export function StatusBadge({ status }: { status: PurchaseStatus }) {
  return (
    <span
      className="inline-block text-xs font-medium px-2 py-0.5 rounded-full border"
      style={{ color: COLOR[status], borderColor: COLOR[status] }}
    >
      {LABEL[status] ?? status}
    </span>
  );
}
