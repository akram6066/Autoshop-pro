"use client";

import Link from "next/link";
import { lowStockRowKey, lowStockSelectKey } from "@/lib/inventory/lowStock";
import { CATEGORY_LABELS, type LowStockProduct } from "@/types/app";
import { StockBadge } from "@/app/(shop)/inventory/_components/StockBadges";

interface LowStockListTableProps {
  rows: LowStockProduct[];
  totalFilteredCount: number;
  page: number;
  totalPages: number;
  pageSize: number;
  roomMap: ReadonlyMap<string, string>;
  onSetPage: (p: number) => void;
  onRestockClick: (item: LowStockProduct) => void;
  /** Owner bulk restock: when onToggle is given each row shows a checkbox. */
  selectedKeys?: ReadonlySet<string>;
  onToggle?: (item: LowStockProduct) => void;
}

export function LowStockListTable({
  rows,
  totalFilteredCount,
  page,
  totalPages,
  pageSize,
  roomMap,
  onSetPage,
  onRestockClick,
  selectedKeys,
  onToggle,
}: LowStockListTableProps) {
  return (
    <div className="hidden sm:block card overflow-x-auto">
      <table className="table-auto-shop" style={{ minWidth: 720 }}>
        <thead>
          <tr>
            {onToggle && (
              <th style={{ width: 32 }}>
                <span className="sr-only">Select</span>
              </th>
            )}
            <th>Product</th>
            <th>SKU</th>
            <th>Location</th>
            <th>Category</th>
            <th style={{ textAlign: "right" }}>Stock</th>
            <th style={{ textAlign: "right" }}>Min</th>
            <th>Status</th>
            <th style={{ textAlign: "right" }}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item, idx) => {
            const roomName = item.room_id ? roomMap.get(item.room_id) : null;
            const showSizeSuffix = Boolean(
              item.size && !item.hasVariants && !item.name.includes(item.size),
            );
            const isOut = item.quantity <= 0;

            return (
              <tr key={lowStockRowKey(item, idx)}>
                {onToggle && (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${item.name} for restock`}
                      checked={
                        selectedKeys?.has(lowStockSelectKey(item)) ?? false
                      }
                      onChange={() => onToggle(item)}
                    />
                  </td>
                )}
                <td>
                  <Link
                    href={`/inventory/${item.id}`}
                    className="font-medium hover:underline"
                    style={{ color: "var(--color-brand-600)" }}
                  >
                    {item.name}
                    {showSizeSuffix ? ` - ${item.size}` : ""}
                  </Link>
                </td>
                <td
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 12,
                    color: "var(--color-ink-tertiary)",
                  }}
                >
                  {item.sku || (
                    <span style={{ color: "var(--color-ink-ghost)" }}>—</span>
                  )}
                </td>
                <td
                  style={{
                    color: "var(--color-ink-secondary)",
                    fontSize: 13,
                  }}
                >
                  {roomName ? (
                    <span
                      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-xs font-medium"
                      style={{
                        background: "var(--color-surface-2)",
                        color: "var(--color-ink-secondary)",
                        border: "1px solid var(--color-border-subtle)",
                      }}
                    >
                      <svg
                        width="11"
                        height="11"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        className="shrink-0"
                        aria-hidden="true"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="2"
                          d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"
                        />
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="2"
                          d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"
                        />
                      </svg>
                      <span>{roomName}</span>
                    </span>
                  ) : (
                    <span style={{ color: "var(--color-ink-ghost)" }}>—</span>
                  )}
                </td>
                <td>
                  <span className="badge badge-neutral">
                    {CATEGORY_LABELS[item.category]}
                  </span>
                </td>
                <td style={{ textAlign: "right" }}>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-lg text-sm font-bold border ${
                      isOut
                        ? "bg-danger/10 text-danger border-danger/20"
                        : "bg-warning/10 text-warning border-warning/20"
                    }`}
                  >
                    {item.quantity}
                  </span>
                </td>
                <td
                  style={{
                    textAlign: "right",
                    color: "var(--color-ink-secondary)",
                  }}
                >
                  {item.min_stock}
                </td>
                <td>
                  <StockBadge
                    qty={Math.max(0, item.quantity)}
                    minStock={item.min_stock}
                  />
                </td>
                <td>
                  <div className="flex items-center gap-1.5 justify-end">
                    <button
                      type="button"
                      onClick={() => onRestockClick(item)}
                      className="btn btn-secondary btn-sm"
                    >
                      Restock
                    </button>
                    <Link
                      href={`/inventory/${item.id}`}
                      className="btn btn-ghost btn-sm"
                    >
                      View
                    </Link>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {totalPages > 1 && (
        <div
          className="flex items-center justify-between px-4 py-3"
          style={{ borderTop: "1px solid var(--color-border-subtle)" }}
        >
          <span
            className="text-sm"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            {page * pageSize + 1}–
            {Math.min((page + 1) * pageSize, totalFilteredCount)} of{" "}
            {totalFilteredCount}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={page === 0}
              onClick={() => onSetPage(page - 1)}
            >
              ← Prev
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={page >= totalPages - 1}
              onClick={() => onSetPage(page + 1)}
            >
              Next →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
