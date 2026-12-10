"use client";

import { useState, useMemo } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import Link from "next/link";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import {
  useProducts,
  useDeleteProduct,
  useBulkDeleteProducts,
} from "@/hooks/useProducts";
import { useRooms } from "@/hooks/useRooms";
import { useCategories } from "@/hooks/useCategories";
import { useShopVariants } from "@/hooks/useVariants";
import {
  useInventoryLevels,
  buildInventoryLocationRows,
  type InventoryLocationRow,
} from "@/hooks/useInventoryLevels";
import { useDebounce } from "@/hooks/useDebounce";
import type { Category, ProductVariant } from "@/types/app";
import { useShopLimits } from "@/hooks/useShopLimits";
import { LimitWarningBanner } from "@/components/shop/LimitWarningBanner";
import { friendlyError } from "@/lib/api/errors";
import { InventoryFilters } from "./_components/InventoryFilters";
import { InventoryTable } from "./_components/InventoryTable";
import { InventoryMobileList } from "./_components/InventoryMobileList";
import {
  DeleteProductModal,
  type DeletingProductTarget,
} from "./_components/DeleteProductModal";
import { BulkDeleteModal } from "./_components/BulkDeleteModal";
import { BulkActionBar } from "./_components/BulkActionBar";
import { TransferModal } from "./_components/TransferModal";
import {
  RestockModal,
  type RestockingProductTarget,
} from "./_components/RestockModal";
import { CustomerDisplayModal } from "@/components/shop/CustomerDisplayModal";
import { restockRoute } from "@/lib/inventory/restockTarget";
import { matchProduct, searchTerms } from "@/lib/products/productSearch";
import { withFuzzyFallback } from "@/lib/search/smartSearch";

export default function InventoryPage() {
  const router = useRouter();
  const shopId = useAuthStore(selectShopId);
  const { limits } = useShopLimits();
  const { data: products = [], isLoading: isLoadingProducts } =
    useProducts(shopId);
  const { mutate: deleteProduct, isPending: isDeleting } = useDeleteProduct();
  const { mutate: bulkDeleteProducts, isPending: isBulkDeleting } =
    useBulkDeleteProducts();
  const { data: rooms = [] } = useRooms(shopId);
  const { data: categories = [] } = useCategories(shopId);
  const { data: allVariants = [], isLoading: isLoadingVariants } =
    useShopVariants(shopId);

  const { data: levels = [] } = useInventoryLevels(shopId);

  const isLoading = isLoadingProducts || isLoadingVariants;

  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search, 300);
  const [roomFilter, setRoomFilter] = useState<string>("all");
  const [categoryFilter, setCategoryFilter] = useState<Category | "all">("all");
  const [sortBy, setSortBy] = useState<"name" | "qty" | "price">("name");
  const [page, setPage] = useState(0);

  // Multi-selection state (tracks canonical product IDs)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isBulkDeleteModalOpen, setIsBulkDeleteModalOpen] = useState(false);

  const [customerDisplayRow, setCustomerDisplayRow] =
    useState<InventoryLocationRow | null>(null);

  const [deletingProduct, setDeletingProduct] =
    useState<DeletingProductTarget | null>(null);
  const [transferringProduct, setTransferringProduct] = useState<{
    id: string;
    name: string;
    size?: string | null;
    sku?: string | null;
    room_id: string | null;
  } | null>(null);

  const [restockingProduct, setRestockingProduct] =
    useState<RestockingProductTarget | null>(null);

  const PAGE_SIZE = 100;

  const variantsByProduct = useMemo(() => {
    const map = new Map<string, ProductVariant[]>();
    for (const v of allVariants) {
      const arr = map.get(v.product_id) ?? [];
      arr.push(v);
      map.set(v.product_id, arr);
    }
    return map;
  }, [allVariants]);

  // A product with sizes keeps its stock on its sizes (the database refuses a
  // product-level movement), so its Restock opens the product page, where the
  // person chooses which size to restock. Products without sizes restock here.
  function handleRestockClick(p: RestockingProductTarget) {
    if (restockRoute(p.id, variantsByProduct) === "product-page") {
      router.push(`/inventory/${p.id}`);
      return;
    }
    setRestockingProduct(p);
  }

  const locationRows = useMemo(
    () =>
      buildInventoryLocationRows({
        products,
        variantsByProduct,
        levels,
        rooms,
        roomFilter,
      }),
    [products, variantsByProduct, levels, rooms, roomFilter],
  );

  const filteredRows = useMemo(() => {
    const terms = searchTerms(debouncedSearch);
    // Name, size, SKU, category or location, in any combination; one typo is tolerated only when
    // nothing matches exactly. The list keeps the sort order the person chose.
    const result = withFuzzyFallback(
      locationRows,
      terms.length > 0,
      (row, opts) => {
        const matchCat =
          categoryFilter === "all" || row.product.category === categoryFilter;
        return (
          matchCat &&
          matchProduct(
            terms,
            row.product,
            variantsByProduct.get(row.product.id) ?? [],
            row.roomName ?? "",
            opts,
          ).matches
        );
      },
    );

    return [...result].sort((a, b) => {
      if (sortBy === "qty") {
        if (a.roomQty !== b.roomQty) return a.roomQty - b.roomQty;
        return a.product.name.localeCompare(b.product.name);
      }
      if (sortBy === "price") {
        if (b.product.price !== a.product.price) {
          return b.product.price - a.product.price;
        }
        return a.product.name.localeCompare(b.product.name);
      }
      const byName = a.product.name.localeCompare(b.product.name);
      if (byName !== 0) return byName;
      if (b.roomQty !== a.roomQty) return b.roomQty - a.roomQty;
      return (a.roomName ?? "").localeCompare(b.roomName ?? "");
    });
  }, [
    locationRows,
    variantsByProduct,
    debouncedSearch,
    categoryFilter,
    sortBy,
  ]);

  const filteredProductIds = useMemo(
    () => Array.from(new Set(filteredRows.map((r) => r.product.id))),
    [filteredRows],
  );

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const paginatedRows = filteredRows.slice(
    page * PAGE_SIZE,
    (page + 1) * PAGE_SIZE,
  );
  const pageProductIds = useMemo(
    () => Array.from(new Set(paginatedRows.map((r) => r.product.id))),
    [paginatedRows],
  );

  // Selection helpers
  const handleToggleSelect = (productId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) {
        next.delete(productId);
      } else {
        next.add(productId);
      }
      return next;
    });
  };

  const isAllPageSelected =
    pageProductIds.length > 0 &&
    pageProductIds.every((id) => selectedIds.has(id));
  const isSomePageSelected = pageProductIds.some((id) => selectedIds.has(id));

  const handleSelectAllPage = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (isAllPageSelected) {
        for (const id of pageProductIds) next.delete(id);
      } else {
        for (const id of pageProductIds) next.add(id);
      }
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds(new Set(filteredProductIds));
  };

  const handleDeselectAll = () => {
    setSelectedIds(new Set());
  };

  const isAllFilteredSelected =
    filteredProductIds.length > 0 &&
    selectedIds.size >= filteredProductIds.length &&
    filteredProductIds.every((id) => selectedIds.has(id));

  const selectedProducts = useMemo(
    () => products.filter((p) => selectedIds.has(p.id)),
    [products, selectedIds],
  );

  const lowStockCount = useMemo(() => {
    return locationRows.filter((row) => {
      if (row.hasVariants) {
        return row.roomVariants.some((v) => v.quantity <= v.min_stock);
      }
      return row.roomQty <= row.product.min_stock;
    }).length;
  }, [locationRows]);

  const productLimitItem = limits
    ? [
        {
          label: "products",
          current: products.filter((p) => !p.is_archived).length,
          max: limits.maxProductsPerShop,
        },
      ]
    : [];

  const totalPieces = useMemo(() => {
    let sum = 0;
    for (const p of products) {
      if (p.is_archived) continue;
      const variants = variantsByProduct.get(p.id);
      if (variants && variants.length > 0) {
        sum += variants.reduce((acc, v) => acc + (Number(v.quantity) || 0), 0);
      } else {
        sum += Number(p.quantity) || 0;
      }
    }
    return sum;
  }, [products, variantsByProduct]);

  const exportRowsToCsv = (
    rowsToExport: InventoryLocationRow[],
    filenamePrefix: string,
  ) => {
    const escapeCsvField = (f: string | number) =>
      `"${String(f).replace(/"/g, '""')}"`;
    const csvRows = [
      [
        "SKU",
        "Name",
        "Location",
        "Category",
        "Quantity",
        "Min Stock",
        "Price (KES)",
        "Status",
      ],
      ...rowsToExport.map((row) => {
        const p = row.product;
        const minQty =
          row.hasVariants && row.roomVariants.length > 0
            ? Math.max(...row.roomVariants.map((v) => v.min_stock))
            : p.min_stock;
        const isLow = row.hasVariants
          ? row.roomVariants.some((v) => v.quantity <= v.min_stock)
          : row.roomQty <= minQty;
        const status =
          row.roomQty === 0 ? "Out of Stock" : isLow ? "Low Stock" : "In Stock";

        return [
          p.sku,
          p.name,
          row.roomName ?? "—",
          p.category,
          String(row.roomQty),
          String(minQty),
          p.price.toFixed(2),
          status,
        ];
      }),
    ];
    const csv = csvRows.map((r) => r.map(escapeCsvField).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${filenamePrefix}-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Export selected products (per-location rows) as CSV
  const handleExportSelected = () => {
    const selectedLocationRows = locationRows.filter((r) =>
      selectedIds.has(r.product.id),
    );
    if (selectedLocationRows.length === 0) return;
    exportRowsToCsv(selectedLocationRows, "inventory-selected");
    toast.success(
      `Exported ${selectedLocationRows.length} location row${selectedLocationRows.length !== 1 ? "s" : ""} to CSV.`,
    );
  };

  // Bulk deletion handler
  const handleConfirmBulkDelete = () => {
    const ids = Array.from(selectedIds);
    if (!shopId || ids.length === 0) return;
    bulkDeleteProducts(
      { shopId, productIds: ids },
      {
        onSuccess: (result) => {
          if (result.status === "error") {
            toast.error(
              friendlyError(result.error, "Failed to delete products"),
            );
            return;
          }
          if (result.status === "offline") {
            toast.warning("Saved offline — will sync when reconnected.");
          } else {
            toast.success(`Successfully deleted ${ids.length} products.`);
          }
          setSelectedIds(new Set());
          setIsBulkDeleteModalOpen(false);
        },
        onError: (err) => {
          toast.error(
            err instanceof Error ? err.message : "Failed to delete products",
          );
        },
      },
    );
  };

  return (
    <div>
      {/* Product limit warning */}
      {productLimitItem.length > 0 && (
        <LimitWarningBanner
          items={productLimitItem}
          upgradeHref="/billing?plan=pro"
        />
      )}

      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-6">
        <div>
          <h1
            className="text-2xl font-semibold mb-1"
            style={{ color: "var(--color-ink-primary)" }}
          >
            Inventory
          </h1>
          <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
            {totalPieces} total pieces
            {lowStockCount > 0 && (
              <Link
                href="/stock-alerts"
                className="badge badge-warning ml-2 hover:opacity-85 transition-opacity"
              >
                {lowStockCount} low stock
              </Link>
            )}
            {selectedIds.size > 0 && (
              <span className="badge badge-info ml-2">
                {selectedIds.size} selected
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={() => exportRowsToCsv(filteredRows, "inventory-report")}
            className="btn btn-secondary"
            disabled={filteredRows.length === 0}
            title="Export Excel/CSV"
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
          <Link href="/inventory/new" className="btn btn-primary">
            <svg width="16" height="16" fill="none" viewBox="0 0 24 24">
              <path
                d="M12 5v14M5 12h14"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
            <span className="hidden sm:inline">Add product</span>
            <span className="sm:hidden">Add</span>
          </Link>
        </div>
      </div>

      <InventoryFilters
        search={search}
        onSearchChange={(v) => {
          setSearch(v);
          setPage(0);
          setSelectedIds(new Set());
        }}
        roomFilter={roomFilter}
        onRoomFilterChange={(v) => {
          setRoomFilter(v);
          setPage(0);
          setSelectedIds(new Set());
        }}
        categoryFilter={categoryFilter}
        onCategoryFilterChange={(v) => {
          setCategoryFilter(v);
          setPage(0);
          setSelectedIds(new Set());
        }}
        sortBy={sortBy}
        onSortByChange={(v) => {
          setSortBy(v);
          setPage(0);
        }}
        rooms={rooms}
        categories={categories}
      />

      {/* Table / Mobile Cards */}
      {isLoading && products.length === 0 ? (
        <div className="card">
          {Array.from({ length: 6 }).map((_, i) => (
            <div
              key={i}
              className="h-14 mx-4 my-2 rounded-lg animate-pulse-soft"
              style={{ background: "var(--color-skeleton-subtle)" }}
            />
          ))}
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="card p-12 text-center">
          <p
            className="text-lg mb-1"
            style={{ color: "var(--color-ink-secondary)" }}
          >
            No products found
          </p>
          <p
            className="text-sm mb-4"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            {search || roomFilter !== "all" || categoryFilter !== "all"
              ? "Try adjusting your filters"
              : "Add your first product to get started"}
          </p>
          {!search && roomFilter === "all" && categoryFilter === "all" && (
            <Link href="/inventory/new" className="btn btn-primary btn-sm">
              Add product
            </Link>
          )}
        </div>
      ) : (
        <>
          <InventoryMobileList
            rows={paginatedRows}
            totalFilteredCount={filteredRows.length}
            page={page}
            totalPages={totalPages}
            PAGE_SIZE={PAGE_SIZE}
            selectedIds={selectedIds}
            onToggleSelect={handleToggleSelect}
            onSetPage={setPage}
            onDeleteClick={setDeletingProduct}
            onTransferClick={setTransferringProduct}
            onRestockClick={handleRestockClick}
            onShowCustomer={setCustomerDisplayRow}
          />
          <InventoryTable
            rows={paginatedRows}
            totalFilteredCount={filteredRows.length}
            page={page}
            totalPages={totalPages}
            PAGE_SIZE={PAGE_SIZE}
            selectedIds={selectedIds}
            isAllPageSelected={isAllPageSelected}
            isSomePageSelected={isSomePageSelected}
            onToggleSelect={handleToggleSelect}
            onSelectAllPage={handleSelectAllPage}
            onSetPage={setPage}
            onDeleteClick={setDeletingProduct}
            onTransferClick={setTransferringProduct}
            onRestockClick={handleRestockClick}
            onShowCustomer={setCustomerDisplayRow}
          />
        </>
      )}

      {/* Bulk actions floating toolbar */}
      <BulkActionBar
        selectedCount={selectedIds.size}
        totalFilteredCount={filteredProductIds.length}
        isAllFilteredSelected={isAllFilteredSelected}
        onSelectAllFiltered={handleSelectAllFiltered}
        onDeselectAll={handleDeselectAll}
        onExportSelected={handleExportSelected}
        onOpenBulkDelete={() => setIsBulkDeleteModalOpen(true)}
        isDeleting={isBulkDeleting}
      />

      {/* Bulk Delete Modal */}
      {isBulkDeleteModalOpen && (
        <BulkDeleteModal
          selectedProducts={selectedProducts}
          isDeleting={isBulkDeleting}
          onClose={() => setIsBulkDeleteModalOpen(false)}
          onConfirm={handleConfirmBulkDelete}
        />
      )}

      {/* Single Delete Product Modal */}
      <DeleteProductModal
        product={deletingProduct}
        isDeleting={isDeleting}
        onClose={() => setDeletingProduct(null)}
        onConfirm={() => {
          if (!shopId || !deletingProduct) return;
          const targetId = deletingProduct.id;
          const targetName = deletingProduct.name;
          deleteProduct(
            { shopId, productId: targetId },
            {
              onSuccess: (result) => {
                if (result.status === "error") {
                  toast.error(
                    friendlyError(result.error, "Failed to delete product"),
                  );
                  return;
                }
                if (result.status === "offline") {
                  toast.warning("Saved offline — will sync when reconnected.");
                } else {
                  toast.success(`"${targetName}" deleted successfully.`);
                }
                setSelectedIds((prev) => {
                  if (prev.has(targetId)) {
                    const next = new Set(prev);
                    next.delete(targetId);
                    return next;
                  }
                  return prev;
                });
                setDeletingProduct(null);
              },
              onError: (err) => {
                toast.error(
                  err instanceof Error
                    ? err.message
                    : "Failed to delete product",
                );
              },
            },
          );
        }}
      />

      {restockingProduct && (
        <RestockModal
          key={`restock-${restockingProduct.id}-${restockingProduct.room_id ?? ""}`}
          product={restockingProduct}
          onClose={() => setRestockingProduct(null)}
        />
      )}

      {transferringProduct && (
        <TransferModal
          key={`transfer-${transferringProduct.id}-${transferringProduct.room_id ?? ""}`}
          product={transferringProduct}
          onClose={() => setTransferringProduct(null)}
        />
      )}

      {customerDisplayRow && (
        <CustomerDisplayModal
          isOpen={!!customerDisplayRow}
          item={{
            id: customerDisplayRow.product.id,
            name: customerDisplayRow.product.name,
            sku: customerDisplayRow.product.sku,
            category: customerDisplayRow.product.category,
            price: customerDisplayRow.product.price,
            quantity: customerDisplayRow.roomQty,
            size: customerDisplayRow.product.size,
            room_name: customerDisplayRow.roomName,
            variants: customerDisplayRow.roomVariants.map((v) => ({
              id: v.id,
              size: v.size,
              sku: v.sku,
              quantity: v.quantity,
              price: v.price,
            })),
          }}
          onClose={() => setCustomerDisplayRow(null)}
          actionLabel="Sell in POS"
          onAction={() => {
            router.push("/pos");
          }}
        />
      )}
    </div>
  );
}
