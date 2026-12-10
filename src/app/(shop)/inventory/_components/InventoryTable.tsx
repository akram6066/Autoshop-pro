"use client";

import { useCan } from "@/hooks/useCan";
import { useEffect, useRef } from "react";
import Link from "next/link";
import { formatCurrency } from "@/lib/utils";
import { CATEGORY_LABELS } from "@/types/app";
import type { InventoryLocationRow } from "@/hooks/useInventoryLevels";
import { StockBadge, VariantStockBadge } from "./StockBadges";
import type { DeletingProductTarget } from "./DeleteProductModal";
import type { RestockingProductTarget } from "./RestockModal";

interface InventoryTableProps {
  rows: InventoryLocationRow[];
  totalFilteredCount: number;
  page: number;
  totalPages: number;
  PAGE_SIZE: number;
  selectedIds: Set<string>;
  isAllPageSelected: boolean;
  isSomePageSelected: boolean;
  onToggleSelect: (productId: string) => void;
  onSelectAllPage: () => void;
  onSetPage: (p: number) => void;
  onDeleteClick: (p: DeletingProductTarget) => void;
  onTransferClick: (p: {
    id: string;
    name: string;
    size?: string | null;
    sku?: string | null;
    room_id: string | null;
  }) => void;
  onRestockClick: (p: RestockingProductTarget) => void;
  onShowCustomer?: (row: InventoryLocationRow) => void;
}

export function InventoryTable({
  rows,
  totalFilteredCount,
  page,
  totalPages,
  PAGE_SIZE,
  selectedIds,
  isAllPageSelected,
  isSomePageSelected,
  onToggleSelect,
  onSelectAllPage,
  onSetPage,
  onDeleteClick,
  onTransferClick,
  onRestockClick,
  onShowCustomer,
}: InventoryTableProps) {
  const canTransfer = useCan("adjust_stock");
  const headerCheckboxRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate =
        isSomePageSelected && !isAllPageSelected;
    }
  }, [isSomePageSelected, isAllPageSelected]);

  return (
    <div className="hidden sm:block card overflow-x-auto">
      <table className="table-auto-shop" style={{ minWidth: 680 }}>
        <thead>
          <tr>
            <th style={{ width: 44, paddingLeft: 16, paddingRight: 8 }}>
              <input
                ref={headerCheckboxRef}
                type="checkbox"
                checked={isAllPageSelected}
                onChange={onSelectAllPage}
                className="cursor-pointer rounded border-gray-300 accent-blue-600"
                style={{ width: 16, height: 16 }}
                aria-label="Select all products on page"
              />
            </th>
            <th>Product</th>
            <th>SKU</th>
            <th>Size</th>
            <th>Location</th>
            <th>Category</th>
            <th style={{ textAlign: "right" }}>Price</th>
            <th style={{ textAlign: "right" }}>Qty</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const { product, hasVariants, roomVariants } = row;
            const isSelected = selectedIds.has(product.id);
            const isMultiRoom = row.sharedRoomCount > 1;
            const variantPrices = hasVariants
              ? roomVariants.map((v) => v.price)
              : [];
            const minVarPrice =
              variantPrices.length > 0 ? Math.min(...variantPrices) : null;
            const maxVarPrice =
              variantPrices.length > 0 ? Math.max(...variantPrices) : null;

            return (
              <tr
                key={row.rowKey}
                data-testid={`inventory-table-row-${row.rowKey}`}
                style={{
                  background: isSelected
                    ? "var(--color-surface-selected, rgba(37, 99, 235, 0.06))"
                    : undefined,
                }}
              >
                <td style={{ width: 44, paddingLeft: 16, paddingRight: 8 }}>
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => onToggleSelect(product.id)}
                    className="cursor-pointer rounded border-gray-300 accent-blue-600"
                    style={{ width: 16, height: 16 }}
                    aria-label={`Select ${product.name}${row.roomName ? ` (${row.roomName})` : ""}`}
                  />
                </td>
                <td>
                  <Link
                    href={`/inventory/${product.id}`}
                    className="font-medium hover:underline"
                    style={{ color: "var(--color-brand-600)" }}
                  >
                    {product.name}
                  </Link>
                </td>
                <td
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 12,
                    color: "var(--color-ink-tertiary)",
                  }}
                >
                  {product.sku || (
                    <span style={{ color: "var(--color-ink-ghost)" }}>—</span>
                  )}
                </td>
                <td
                  style={{
                    color: "var(--color-ink-secondary)",
                    fontSize: 13,
                  }}
                  title={
                    hasVariants && roomVariants.length > 0
                      ? roomVariants
                          .map((v) => `${v.size}: ${v.quantity}`)
                          .join(" • ")
                      : undefined
                  }
                >
                  {hasVariants ? (
                    roomVariants.length === 1 && isMultiRoom ? (
                      <span>{roomVariants[0].size}</span>
                    ) : (
                      <span style={{ color: "var(--color-ink-tertiary)" }}>
                        {roomVariants.length} size
                        {roomVariants.length !== 1 ? "s" : ""}
                      </span>
                    )
                  ) : (
                    product.size || (
                      <span style={{ color: "var(--color-ink-ghost)" }}>—</span>
                    )
                  )}
                </td>
                <td
                  data-testid={`inventory-table-location-${row.rowKey}`}
                  style={{
                    color: "var(--color-ink-secondary)",
                    fontSize: 13,
                  }}
                >
                  {row.roomName ? (
                    <span
                      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-xs font-medium"
                      title={
                        isMultiRoom
                          ? `${row.roomName}: ${row.roomQty} in stock (${row.shopTotalQty} total across ${row.sharedRoomCount} locations)`
                          : `${row.roomName}: ${row.roomQty} in stock`
                      }
                      style={{
                        background: isMultiRoom
                          ? "var(--color-badge-blue-bg)"
                          : "var(--color-surface-2)",
                        color: isMultiRoom
                          ? "var(--color-badge-blue-text)"
                          : "var(--color-ink-secondary)",
                        border: isMultiRoom
                          ? "1px solid var(--color-badge-blue-border)"
                          : "1px solid var(--color-border-subtle)",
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
                      <span>{row.roomName}</span>
                    </span>
                  ) : (
                    <span style={{ color: "var(--color-ink-ghost)" }}>—</span>
                  )}
                </td>
                <td>
                  <span className="badge badge-neutral">
                    {CATEGORY_LABELS[product.category]}
                  </span>
                </td>
                <td style={{ textAlign: "right", fontWeight: 500 }}>
                  {hasVariants ? (
                    minVarPrice !== null ? (
                      minVarPrice === maxVarPrice ? (
                        formatCurrency(minVarPrice)
                      ) : (
                        <span className="text-xs">
                          from {formatCurrency(minVarPrice)}
                        </span>
                      )
                    ) : (
                      <span style={{ color: "var(--color-ink-ghost)" }}>—</span>
                    )
                  ) : (
                    formatCurrency(product.price)
                  )}
                </td>
                <td
                  data-testid={`inventory-table-qty-${row.rowKey}`}
                  style={{ textAlign: "right", fontWeight: 600 }}
                  title={
                    isMultiRoom
                      ? `${row.roomQty} in ${row.roomName ?? "this location"} (${row.shopTotalQty} total across shop)`
                      : undefined
                  }
                >
                  {row.roomQty}
                </td>
                <td>
                  {hasVariants ? (
                    <VariantStockBadge variants={roomVariants} />
                  ) : (
                    <StockBadge
                      qty={row.roomQty}
                      minStock={product.min_stock}
                    />
                  )}
                </td>
                <td>
                  <div className="flex items-center gap-1 justify-end">
                    {canTransfer && (
                      <button
                        type="button"
                        onClick={() =>
                          onTransferClick({
                            id: product.id,
                            name: product.name,
                            size: product.size,
                            sku: product.sku,
                            room_id: row.roomId ?? product.room_id,
                          })
                        }
                        className="btn btn-ghost btn-sm btn-icon"
                        title={
                          row.roomName
                            ? `Transfer from ${row.roomName}`
                            : "Transfer Stock"
                        }
                      >
                        <svg
                          width="14"
                          height="14"
                          fill="none"
                          viewBox="0 0 24 24"
                        >
                          <path
                            d="M8 7h12m0 0l-4-4m4 4l-4 4m4 5H4m0 0l4 4m-4-4l4-4"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        onRestockClick({
                          id: product.id,
                          name: product.name,
                          size: product.size,
                          sku: product.sku,
                          currentQty: row.roomQty,
                          room_id: row.roomId ?? product.room_id,
                          roomName: row.roomName,
                        })
                      }
                      className="btn btn-ghost btn-sm btn-icon"
                      title={
                        row.roomName ? `Restock ${row.roomName}` : "Restock"
                      }
                    >
                      <svg
                        width="14"
                        height="14"
                        fill="none"
                        viewBox="0 0 24 24"
                      >
                        <path
                          d="M12 5v14m-7-7h14"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                    {onShowCustomer && (
                      <button
                        type="button"
                        onClick={() => onShowCustomer(row)}
                        className="btn btn-ghost btn-sm btn-icon"
                        title="Show Customer View"
                        aria-label="Show Customer View"
                      >
                        <svg
                          width="14"
                          height="14"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth="1.75"
                            d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                          />
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth="1.75"
                            d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                          />
                        </svg>
                      </button>
                    )}
                    <Link
                      href={`/inventory/${product.id}`}
                      className="btn btn-ghost btn-sm btn-icon"
                      title="Edit Product"
                    >
                      <svg
                        width="14"
                        height="14"
                        fill="none"
                        viewBox="0 0 24 24"
                      >
                        <path
                          d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                        />
                        <path
                          d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </Link>
                    <button
                      type="button"
                      onClick={() =>
                        onDeleteClick({
                          id: product.id,
                          name: product.name,
                          size: product.size,
                          sku: product.sku,
                          roomName: row.roomName,
                          roomQty: row.roomQty,
                          sharedRoomCount: row.sharedRoomCount,
                          shopTotalQty: row.shopTotalQty,
                        })
                      }
                      className="btn btn-ghost btn-sm btn-icon"
                      style={{ color: "var(--color-danger)" }}
                      title="Delete Product"
                    >
                      <svg
                        width="14"
                        height="14"
                        fill="none"
                        viewBox="0 0 24 24"
                      >
                        <path
                          d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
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
            {page * PAGE_SIZE + 1}–
            {Math.min((page + 1) * PAGE_SIZE, totalFilteredCount)} of{" "}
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
