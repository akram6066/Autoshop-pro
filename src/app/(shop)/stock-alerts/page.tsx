"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { SearchBar } from "@/components/ui/SearchBar";
import { useCan } from "@/hooks/useCan";
import {
  useAuthStore,
  selectShopId,
  selectPurchasingEnabled,
} from "@/stores/authStore";
import { useRestockWorkspace } from "@/stores/restockStore";
import { lowStockSelectKey } from "@/lib/inventory/lowStock";
import { useLowStockProducts } from "@/hooks/useLowStockProducts";
import { useRooms } from "@/hooks/useRooms";
import { useCategories } from "@/hooks/useCategories";
import { useDebounce } from "@/hooks/useDebounce";
import {
  LOW_STOCK_PAGE_SIZE,
  countLowStockBreakdown,
  filterLowStockItems,
  sortLowStockItems,
  type LowStockSortBy,
  type LowStockStatusFilter,
} from "@/lib/inventory/lowStock";
import type { LowStockProduct } from "@/types/app";
import {
  RestockModal,
  type RestockingProductTarget,
} from "@/app/(shop)/inventory/_components/RestockModal";
import { StockAdjustmentModal } from "@/app/(shop)/inventory/_components/StockAdjustmentModal";
import { LowStockListTable } from "./_components/LowStockListTable";
import { LowStockMobileList } from "./_components/LowStockMobileList";
import StockAlertsLoading from "./loading";

export default function StockAlertsPage() {
  const router = useRouter();
  const shopId = useAuthStore(selectShopId);
  const isOwner = useCan("manage_purchases");
  const purchasingEnabled = useAuthStore(selectPurchasingEnabled);
  const canBuy = isOwner && purchasingEnabled;
  const workspace = useRestockWorkspace();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { items, isLoading } = useLowStockProducts(shopId);
  const { data: rooms = [] } = useRooms(shopId);
  const { data: categories = [] } = useCategories(shopId);

  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search, 300);
  const [statusFilter, setStatusFilter] = useState<LowStockStatusFilter>("all");
  const [roomFilter, setRoomFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [sortBy, setSortBy] = useState<LowStockSortBy>("recent");
  const [page, setPage] = useState(0);

  const [restockingItem, setRestockingItem] =
    useState<RestockingProductTarget | null>(null);
  const [adjustingItem, setAdjustingItem] = useState<{
    id: string;
    name: string;
    size?: string | null;
    sku?: string | null;
    currentQty: number;
    room_id?: string | null;
    variantId: string;
  } | null>(null);

  const roomMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rooms) {
      map.set(r.id, r.name);
    }
    return map;
  }, [rooms]);

  const categoryOptions = useMemo(() => {
    const names = new Set<string>(categories.map((c) => c.name));
    for (const item of items) {
      if (item.category) names.add(item.category);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [categories, items]);

  const breakdown = useMemo(() => countLowStockBreakdown(items), [items]);

  const filteredItems = useMemo(() => {
    const filtered = filterLowStockItems(items, {
      search: debouncedSearch,
      status: statusFilter,
      roomId: roomFilter,
      category: categoryFilter,
      roomMap,
    });
    return sortLowStockItems(filtered, sortBy);
  }, [
    items,
    debouncedSearch,
    statusFilter,
    roomFilter,
    categoryFilter,
    roomMap,
    sortBy,
  ]);

  const totalPages = Math.max(
    1,
    Math.ceil(filteredItems.length / LOW_STOCK_PAGE_SIZE),
  );
  const safePage = Math.min(page, totalPages - 1);
  const paginatedItems = filteredItems.slice(
    safePage * LOW_STOCK_PAGE_SIZE,
    (safePage + 1) * LOW_STOCK_PAGE_SIZE,
  );

  const hasActiveFilters =
    Boolean(search.trim()) ||
    statusFilter !== "all" ||
    roomFilter !== "all" ||
    categoryFilter !== "all";

  function clearFilters() {
    setSearch("");
    setStatusFilter("all");
    setRoomFilter("all");
    setCategoryFilter("all");
    setPage(0);
  }

  function handleRestockClick(item: LowStockProduct) {
    if (item.hasVariants) {
      if (item.variantId) {
        setAdjustingItem({
          id: item.id,
          name: item.baseName ?? item.name,
          size: item.size,
          sku: item.sku,
          currentQty: item.quantity,
          room_id: item.room_id,
          variantId: item.variantId,
        });
      } else {
        router.push(`/inventory/${item.id}`);
      }
      return;
    }

    setRestockingItem({
      id: item.id,
      name: item.baseName ?? item.name,
      size: item.size,
      sku: item.sku,
      currentQty: item.quantity,
      room_id: item.room_id,
      roomName: item.room_id ? (roomMap.get(item.room_id) ?? null) : null,
    });
  }

  function toggleSelected(item: LowStockProduct) {
    const key = lowStockSelectKey(item);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /** Selected rows go to the restock workspace: no stock changes here, no supplier or cost decided yet. */
  function restockSelected() {
    if (!shopId || !workspace.ready) return;
    const picked = filteredItems.filter(
      (i) =>
        selected.has(lowStockSelectKey(i)) &&
        i.room_id &&
        (!i.hasVariants || i.variantId),
    );
    if (picked.length === 0) return;
    workspace.addLines(
      picked.map((i) => ({
        productId: i.id,
        variantId: i.variantId ?? null,
        name: i.baseName ?? i.name,
        size: i.size,
        sku: i.sku,
        locationId: i.room_id as string,
        currentQty: i.quantity,
        minStock: i.min_stock,
      })),
    );
    router.push("/purchases/restock");
  }

  function exportCsv() {
    if (filteredItems.length === 0) return;
    const escapeCsvField = (f: string | number) =>
      `"${String(f).replace(/"/g, '""')}"`;

    const csvRows = [
      [
        "Product",
        "SKU",
        "Size",
        "Location",
        "Category",
        "Stock",
        "Min Stock",
        "Status",
      ],
      ...filteredItems.map((item) => [
        item.name,
        item.sku || "",
        item.size || "",
        item.room_id ? (roomMap.get(item.room_id) ?? "") : "",
        item.category,
        String(item.quantity),
        String(item.min_stock),
        item.quantity <= 0 ? "Out of Stock" : "Low Stock",
      ]),
    ];

    const csv = csvRows.map((r) => r.map(escapeCsvField).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `stock-alerts-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (isLoading && items.length === 0) {
    return <StockAlertsLoading />;
  }

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-6">
        <div>
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-400 hover:text-brand-300 transition-colors mb-2"
          >
            ← Dashboard
          </Link>
          <h1
            className="text-2xl font-semibold mb-1.5"
            style={{ color: "var(--color-ink-primary)" }}
          >
            Stock Alerts
          </h1>
          <div className="flex items-center flex-wrap gap-2 text-sm">
            <span style={{ color: "var(--color-ink-tertiary)" }}>
              {breakdown.total} {breakdown.total === 1 ? "alert" : "alerts"}
            </span>
            {breakdown.outOfStock > 0 && (
              <span className="badge badge-danger">
                {breakdown.outOfStock} out of stock
              </span>
            )}
            {breakdown.runningLow > 0 && (
              <span className="badge badge-warning">
                {breakdown.runningLow} running low
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          {canBuy && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={selected.size === 0 || !workspace.ready}
              onClick={restockSelected}
            >
              Restock selected ({selected.size})
            </button>
          )}
          <button
            type="button"
            onClick={exportCsv}
            className="btn btn-secondary"
            disabled={filteredItems.length === 0}
            title="Export CSV"
          >
            <svg width="16" height="16" fill="none" viewBox="0 0 24 24">
              <path
                d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="hidden sm:inline">Export CSV</span>
          </button>
        </div>
      </div>

      {/* Status filter pills */}
      {items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 mb-4">
          {(
            [
              { key: "all", label: `All (${breakdown.total})` },
              { key: "out", label: `Out of stock (${breakdown.outOfStock})` },
              { key: "low", label: `Running low (${breakdown.runningLow})` },
            ] as const
          ).map((pill) => {
            const active = statusFilter === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                onClick={() => {
                  setStatusFilter(pill.key);
                  setPage(0);
                }}
                aria-pressed={active}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                  active
                    ? "bg-brand-500 text-white border-brand-600"
                    : "bg-[var(--color-surface-0)] text-[var(--color-ink-secondary)] border-[var(--color-border-input)] hover:bg-[var(--color-surface-2)]"
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Search, Location, Category & Sort */}
      {items.length > 0 && (
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 mb-5">
          <SearchBar
            value={search}
            onChange={(v) => {
              setSearch(v);
              setPage(0);
            }}
            placeholder="Search low stock products..."
            className="w-full sm:flex-1 sm:min-w-64"
          />

          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
            <select
              aria-label="Filter by location"
              className="input flex-1 sm:w-auto"
              style={{ minWidth: 120 }}
              value={roomFilter}
              onChange={(e) => {
                setRoomFilter(e.target.value);
                setPage(0);
              }}
            >
              <option value="all">All locations</option>
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by category"
              className="input flex-1 sm:w-auto"
              style={{ minWidth: 140 }}
              value={categoryFilter}
              onChange={(e) => {
                setCategoryFilter(e.target.value);
                setPage(0);
              }}
            >
              <option value="all">All categories</option>
              {categoryOptions.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>

            <select
              aria-label="Sort low stock items"
              className="input flex-1 sm:w-auto"
              style={{ minWidth: 130 }}
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value as LowStockSortBy);
                setPage(0);
              }}
            >
              <option value="recent">Latest alerts</option>
              <option value="qty-asc">Lowest stock</option>
              <option value="deficit-desc">Largest deficit</option>
              <option value="name-asc">Name A–Z</option>
            </select>
          </div>
        </div>
      )}

      {/* States & List */}
      {items.length === 0 ? (
        <div className="card p-12 text-center animate-fade-in-up">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-full mb-4 bg-success/10 border border-success/20">
            <svg width="24" height="24" fill="none" viewBox="0 0 24 24">
              <path
                d="M5 12l5 5L20 7"
                stroke="var(--color-success)"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h2 className="text-lg font-bold text-[var(--color-ink-primary)] mb-1">
            All stocked up!
          </h2>
          <p className="text-sm text-[var(--color-ink-secondary)] mb-5">
            No products are currently at or below their minimum stock level.
          </p>
          <div className="flex items-center justify-center gap-2">
            <Link href="/dashboard" className="btn btn-primary btn-sm">
              ← Back to Dashboard
            </Link>
          </div>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="card p-12 text-center">
          <p
            className="text-lg mb-1"
            style={{ color: "var(--color-ink-secondary)" }}
          >
            No matching low stock alerts
          </p>
          <p
            className="text-sm mb-4"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Try adjusting your search or filter selections.
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="btn btn-secondary btn-sm"
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          <LowStockMobileList
            rows={paginatedItems}
            totalFilteredCount={filteredItems.length}
            page={safePage}
            totalPages={totalPages}
            pageSize={LOW_STOCK_PAGE_SIZE}
            roomMap={roomMap}
            onSetPage={setPage}
            onRestockClick={handleRestockClick}
            selectedKeys={canBuy ? selected : undefined}
            onToggle={canBuy ? toggleSelected : undefined}
          />
          <LowStockListTable
            rows={paginatedItems}
            totalFilteredCount={filteredItems.length}
            page={safePage}
            totalPages={totalPages}
            pageSize={LOW_STOCK_PAGE_SIZE}
            roomMap={roomMap}
            onSetPage={setPage}
            onRestockClick={handleRestockClick}
            selectedKeys={canBuy ? selected : undefined}
            onToggle={canBuy ? toggleSelected : undefined}
          />
        </>
      )}

      {restockingItem && (
        <RestockModal
          key={`restock-${restockingItem.id}-${restockingItem.room_id ?? ""}`}
          product={restockingItem}
          onClose={() => setRestockingItem(null)}
        />
      )}

      {adjustingItem && (
        <StockAdjustmentModal
          key={`adjust-${adjustingItem.id}-${adjustingItem.variantId}`}
          product={{
            id: adjustingItem.id,
            name: adjustingItem.name,
            size: adjustingItem.size,
            sku: adjustingItem.sku,
            currentQty: adjustingItem.currentQty,
            room_id: adjustingItem.room_id,
          }}
          variantId={adjustingItem.variantId}
          defaultType="RESTOCK"
          onClose={() => setAdjustingItem(null)}
        />
      )}
    </div>
  );
}
