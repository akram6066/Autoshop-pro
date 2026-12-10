import Link from "next/link";
import {
  DASHBOARD_LOW_STOCK_PREVIEW_LIMIT,
  getDashboardLowStockPreview,
  lowStockRowKey,
} from "@/lib/inventory/lowStock";
import type { LowStockProduct } from "@/types/app";

interface LowStockTableProps {
  items: LowStockProduct[];
  maxItems?: number;
}

export function LowStockTable({
  items,
  maxItems = DASHBOARD_LOW_STOCK_PREVIEW_LIMIT,
}: LowStockTableProps) {
  if (items.length === 0) return null;

  const previewItems = getDashboardLowStockPreview(items, maxItems);
  const hiddenCount = Math.max(0, items.length - previewItems.length);

  return (
    <div className="card overflow-hidden mb-8 animate-fade-in-up relative">
      {/* Subtle top glow line */}
      <div className="absolute top-0 inset-x-0 h-px bg-gradient-to-r from-transparent via-warning/50 to-transparent"></div>

      <div className="px-5 sm:px-6 py-4 flex items-center gap-3 border-b border-[var(--color-border-subtle)]">
        <div className="w-2.5 h-2.5 rounded-full bg-warning animate-pulse shadow-[0_0_8px_var(--color-warning)] shrink-0" />
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="font-semibold text-[var(--color-ink-primary)] truncate">
            Low stock alerts
          </h2>
          {hiddenCount > 0 && (
            <span className="text-xs text-[var(--color-ink-secondary)] hidden sm:inline whitespace-nowrap">
              · Latest {previewItems.length}
            </span>
          )}
        </div>
        <span className="px-2 py-0.5 rounded-full bg-warning/10 text-warning text-xs font-bold ml-auto border border-warning/20 shrink-0">
          {items.length}
        </span>
        <Link
          href="/stock-alerts"
          className="text-xs ml-2 sm:ml-3 font-semibold text-brand-400 hover:text-brand-300 transition-colors whitespace-nowrap shrink-0"
        >
          View all →
        </Link>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="bg-[var(--color-surface-1)] border-b border-[var(--color-border-subtle)] text-xs uppercase tracking-wider text-[var(--color-ink-secondary)] font-semibold">
              <th className="px-4 sm:px-6 py-2.5 sm:py-3">Product</th>
              <th className="px-4 sm:px-6 py-2.5 sm:py-3 hidden sm:table-cell">
                SKU
              </th>
              <th className="px-4 sm:px-6 py-2.5 sm:py-3 text-right">Stock</th>
              <th className="px-4 sm:px-6 py-2.5 sm:py-3 text-right">Min</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--color-border-subtle)]">
            {previewItems.map((product, idx) => {
              const showSizeSuffix = Boolean(
                product.size &&
                !product.hasVariants &&
                !product.name.includes(product.size),
              );
              const isOut = product.quantity <= 0;

              return (
                <tr
                  key={lowStockRowKey(product, idx)}
                  className="hover:bg-[var(--color-surface-2)] transition-colors"
                >
                  <td className="px-4 sm:px-6 py-2.5 sm:py-3 max-w-[180px] sm:max-w-none">
                    <Link
                      href={`/inventory/${product.id}`}
                      className="font-medium text-sm text-[var(--color-ink-primary)] hover:text-brand-500 hover:underline block truncate"
                    >
                      {product.name}
                      {showSizeSuffix ? ` - ${product.size}` : ""}
                    </Link>
                    {product.sku && (
                      <span className="sm:hidden block text-xs font-mono text-[var(--color-ink-secondary)] mt-0.5 truncate">
                        {product.sku}
                      </span>
                    )}
                  </td>
                  <td className="px-4 sm:px-6 py-2.5 sm:py-3 font-mono text-xs text-[var(--color-ink-secondary)] hidden sm:table-cell">
                    {product.sku || "—"}
                  </td>
                  <td className="px-4 sm:px-6 py-2.5 sm:py-3 text-right">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-lg text-sm font-bold border ${
                        isOut
                          ? "bg-danger/10 text-danger border-danger/20"
                          : "bg-warning/10 text-warning border-warning/20"
                      }`}
                    >
                      {product.quantity}
                    </span>
                  </td>
                  <td className="px-4 sm:px-6 py-2.5 sm:py-3 text-right text-[var(--color-ink-secondary)] text-sm">
                    {product.min_stock}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {hiddenCount > 0 && (
        <div className="px-5 sm:px-6 py-3 bg-[var(--color-surface-1)] border-t border-[var(--color-border-subtle)] flex items-center justify-between gap-3 text-xs">
          <span className="text-[var(--color-ink-secondary)]">
            Showing latest {previewItems.length} of {items.length} alerts
          </span>
          <Link
            href="/stock-alerts"
            className="font-semibold text-brand-400 hover:text-brand-300 transition-colors whitespace-nowrap"
          >
            View all {items.length} →
          </Link>
        </div>
      )}
    </div>
  );
}
