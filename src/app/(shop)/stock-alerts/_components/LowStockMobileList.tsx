"use client";

import Link from "next/link";
import { lowStockRowKey, lowStockSelectKey } from "@/lib/inventory/lowStock";
import { CATEGORY_LABELS, type LowStockProduct } from "@/types/app";
import { StockBadge } from "@/app/(shop)/inventory/_components/StockBadges";

interface LowStockMobileListProps {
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

export function LowStockMobileList({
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
}: LowStockMobileListProps) {
  return (
    <div className="sm:hidden space-y-2">
      {rows.map((item, idx) => {
        const roomName = item.room_id ? roomMap.get(item.room_id) : null;
        const showSizeSuffix = Boolean(
          item.size && !item.hasVariants && !item.name.includes(item.size),
        );

        return (
          <div key={lowStockRowKey(item, idx)} className="card px-4 py-3">
            <div className="flex items-start justify-between gap-2.5">
              {onToggle && (
                <input
                  type="checkbox"
                  className="mt-1"
                  aria-label={`Select ${item.name} for restock`}
                  checked={selectedKeys?.has(lowStockSelectKey(item)) ?? false}
                  onChange={() => onToggle(item)}
                />
              )}
              <div className="min-w-0 flex-1">
                <Link
                  href={`/inventory/${item.id}`}
                  className="font-medium text-sm truncate block hover:underline"
                  style={{ color: "var(--color-brand-600)" }}
                >
                  {item.name}
                  {showSizeSuffix ? ` - ${item.size}` : ""}
                </Link>
                <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                  <span
                    className="text-xs font-mono"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {item.sku || "No SKU"}
                  </span>
                  <span className="badge badge-neutral">
                    {CATEGORY_LABELS[item.category]}
                  </span>
                </div>
                {roomName && (
                  <div className="flex items-center gap-1 mt-1.5 flex-wrap">
                    <span
                      className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-md font-medium"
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
                  </div>
                )}
              </div>
              <StockBadge
                qty={Math.max(0, item.quantity)}
                minStock={item.min_stock}
              />
            </div>

            <div className="flex items-center justify-between mt-2.5 pt-2.5 border-t border-[var(--color-border-subtle)] gap-2">
              <span
                className="text-xs font-medium"
                style={{ color: "var(--color-ink-secondary)" }}
              >
                Stock{" "}
                <strong
                  className={
                    item.quantity <= 0 ? "text-danger" : "text-warning"
                  }
                >
                  {item.quantity}
                </strong>{" "}
                · Min <strong>{item.min_stock}</strong>
              </span>
              <div className="flex items-center gap-1.5">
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
            </div>
          </div>
        );
      })}

      {totalPages > 1 && (
        <div className="flex items-center justify-between py-2">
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
