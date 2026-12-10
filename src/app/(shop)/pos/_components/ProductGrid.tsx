"use client";

import { useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { SearchBar } from "@/components/ui/SearchBar";
import { ProductCard } from "@/components/pos/ProductCard";
import { matchProduct, searchTerms } from "@/lib/products/productSearch";
import { withFuzzyFallback, sortByRelevance } from "@/lib/search/smartSearch";
import {
  CustomerDisplayModal,
  type CustomerDisplayItem,
} from "@/components/shop/CustomerDisplayModal";
import {
  resolveProductLocations,
  type LevelRow,
  type ProductLocation,
} from "@/hooks/useInventoryLevels";
import type { AddCartRoomOptions } from "@/hooks/useCart";
import type { Product, ProductVariant, Room } from "@/types/app";

// Only shown when a multi-size product is tapped — defer from initial POS bundle.
const VariantPickerModal = dynamic(
  () =>
    import("./VariantPickerModal").then((m) => ({
      default: m.VariantPickerModal,
    })),
  { ssr: false },
);

interface Props {
  products: Product[];
  isLoading: boolean;
  categories: { name: string }[];
  rooms?: Room[];
  levels?: LevelRow[];
  variantsByProduct: Map<string, ProductVariant[]>;
  onAdd: (
    product: Product,
    variant?: ProductVariant,
    roomOpts?: AddCartRoomOptions,
  ) => void;
}

export interface PosCardItem {
  key: string;
  product: Product;
  displayProduct: Product;
  roomId: string | null;
  roomName: string | null;
  hasVariants: boolean;
  isSharedAcrossRooms: boolean;
  displayLocations: ProductLocation[];
}

const INITIAL_LIMIT = 48;
const SEARCH_LIMIT = 100;

export function ProductGrid({
  products,
  isLoading,
  categories,
  rooms = [],
  levels = [],
  variantsByProduct,
  onAdd,
}: Props) {
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [roomFilter, setRoomFilter] = useState("all");
  const [pickerState, setPickerState] = useState<{
    product: Product;
    initialRoomId: string | null;
  } | null>(null);
  const [customerDisplayState, setCustomerDisplayState] = useState<{
    card: PosCardItem;
    item: CustomerDisplayItem;
  } | null>(null);

  const allCards = useMemo<PosCardItem[]>(() => {
    const roomMap = new Map(rooms.map((r) => [r.id, r.name]));
    const levelsByProduct = new Map<string, LevelRow[]>();
    for (const l of levels) {
      const arr = levelsByProduct.get(l.product_id);
      if (arr) {
        arr.push(l);
      } else {
        levelsByProduct.set(l.product_id, [l]);
      }
    }

    const list: PosCardItem[] = [];

    for (const p of products) {
      if (p.is_archived) continue;
      const pVariants = variantsByProduct.get(p.id) ?? [];
      const hasVariants = pVariants.length > 0;
      const fallbackQty = hasVariants
        ? pVariants.reduce((sum, v) => sum + v.quantity, 0)
        : p.quantity;

      const allLocations = resolveProductLocations(
        { id: p.id, room_id: p.room_id, quantity: fallbackQty },
        levelsByProduct.get(p.id) ?? [],
        roomMap,
      );

      if (allLocations.length === 0) {
        if (roomFilter !== "all") continue;
        list.push({
          key: `${p.id}@unassigned`,
          product: p,
          displayProduct: {
            ...p,
            quantity: Math.max(0, fallbackQty),
          },
          roomId: null,
          roomName: null,
          hasVariants,
          isSharedAcrossRooms: false,
          displayLocations: [],
        });
        continue;
      }

      const visibleLocations =
        roomFilter === "all"
          ? allLocations
          : allLocations.filter((l) => l.roomId === roomFilter);

      const isSharedAcrossRooms = allLocations.length > 1;

      for (const loc of visibleLocations) {
        list.push({
          key: `${p.id}@${loc.roomId}`,
          product: p,
          displayProduct: {
            ...p,
            quantity: loc.quantity,
          },
          roomId: loc.roomId,
          roomName: loc.roomName,
          hasVariants,
          isSharedAcrossRooms,
          displayLocations: [loc],
        });
      }
    }

    return list;
  }, [products, variantsByProduct, levels, rooms, roomFilter]);

  const { filtered, isLimited, totalMatches } = useMemo(() => {
    const q = search.toLowerCase().trim();
    const terms = searchTerms(search);
    const hasActiveFilter =
      q.length >= 2 || categoryFilter !== "all" || roomFilter !== "all";

    // Name, size, SKU, category or location, in any combination; a typo is tolerated only when
    // nothing matches exactly, and the closest matches come first.
    const found = withFuzzyFallback(
      allCards,
      terms.length > 0,
      (card, opts) => {
        const matchCat =
          categoryFilter === "all" || card.product.category === categoryFilter;
        return (
          matchCat &&
          matchProduct(
            terms,
            card.product,
            variantsByProduct.get(card.product.id) ?? [],
            card.roomName ?? "",
            opts,
          ).matches
        );
      },
    );
    const matches = sortByRelevance(
      found,
      terms,
      (card) =>
        `${card.product.name} ${card.product.size ?? ""} ${card.product.sku ?? ""}`,
    );

    const limit = hasActiveFilter ? SEARCH_LIMIT : INITIAL_LIMIT;
    return {
      filtered: matches.slice(0, limit),
      isLimited: matches.length > limit,
      totalMatches: matches.length,
    };
  }, [allCards, variantsByProduct, search, categoryFilter, roomFilter]);

  function handleCardClick(card: PosCardItem) {
    if (card.hasVariants) {
      setPickerState({
        product: card.product,
        initialRoomId:
          card.roomId ?? (roomFilter !== "all" ? roomFilter : null),
      });
      return;
    }

    onAdd(card.product, undefined, {
      roomId: card.roomId ?? card.product.room_id ?? null,
      roomName: card.roomName,
      maxQuantity: card.displayProduct.quantity,
    });
  }

  function handleShowCustomer(card: PosCardItem) {
    const rawVariants = variantsByProduct.get(card.product.id) ?? [];
    const productLevels = levels.filter(
      (l) => l.product_id === card.product.id,
    );
    const scopedVariants =
      card.roomId && productLevels.length > 0
        ? rawVariants.map((v) => {
            const roomVarQty = productLevels
              .filter((l) => l.room_id === card.roomId && l.variant_id === v.id)
              .reduce((sum, l) => sum + l.quantity, 0);
            return {
              id: v.id,
              size: v.size,
              sku: v.sku,
              quantity: Math.max(0, roomVarQty),
              price: v.price,
            };
          })
        : rawVariants.map((v) => ({
            id: v.id,
            size: v.size,
            sku: v.sku,
            quantity: v.quantity,
            price: v.price,
          }));

    setCustomerDisplayState({
      card,
      item: {
        id: card.product.id,
        name: card.product.name,
        sku: card.product.sku,
        category: card.product.category,
        price: card.product.price,
        quantity: card.displayProduct.quantity,
        size: card.product.size,
        room_name: card.roomName,
        variants: scopedVariants,
      },
    });
  }

  const pickerVariants = pickerState
    ? (variantsByProduct.get(pickerState.product.id) ?? [])
    : [];

  return (
    <div className="flex-1 flex flex-col min-w-0 pb-24 sm:pb-0">
      <div className="flex flex-col gap-2 lg:flex-row lg:gap-3 mb-4">
        <SearchBar
          value={search}
          onChange={setSearch}
          placeholder="Search products..."
          className="w-full lg:flex-1 lg:min-w-64"
          autoFocus
        />
        <div className="flex flex-wrap gap-1">
          {rooms.length > 1 && (
            <select
              value={roomFilter}
              onChange={(e) => setRoomFilter(e.target.value)}
              className="select select-sm text-xs font-medium"
              style={{
                height: 32,
                borderRadius: 8,
                background:
                  roomFilter !== "all"
                    ? "var(--color-brand-50)"
                    : "var(--color-surface-0)",
                color:
                  roomFilter !== "all"
                    ? "var(--color-brand-700)"
                    : "var(--color-ink-secondary)",
                borderColor:
                  roomFilter !== "all"
                    ? "var(--color-brand-500)"
                    : "var(--color-border-input)",
              }}
              aria-label="Filter by location"
            >
              <option value="all">All locations</option>
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
          {["all", ...categories.map((c) => c.name)].map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategoryFilter(cat)}
              className="btn btn-sm"
              style={{
                background:
                  categoryFilter === cat
                    ? "var(--color-brand-500)"
                    : "var(--color-surface-0)",
                color:
                  categoryFilter === cat
                    ? "white"
                    : "var(--color-ink-secondary)",
                border: `1px solid ${categoryFilter === cat ? "var(--color-brand-600)" : "var(--color-border-input)"}`,
              }}
            >
              {cat === "all" ? "All" : cat}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto min-h-0 pt-2">
        {isLoading && products.length === 0 ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="h-32 rounded-xl animate-pulse-soft"
                style={{ background: "var(--color-skeleton-subtle)" }}
              />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center text-center py-6">
            <p
              className="text-sm"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              No products match your search
            </p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 stagger">
              {filtered.map((card) => (
                <div key={card.key} className="animate-fade-in-up h-full">
                  <ProductCard
                    product={card.displayProduct}
                    hasVariants={card.hasVariants}
                    locations={card.displayLocations}
                    highlightLocation={card.isSharedAcrossRooms}
                    onAdd={() => handleCardClick(card)}
                    onShowCustomer={() => handleShowCustomer(card)}
                  />
                </div>
              ))}
            </div>
            {isLimited && (
              <p
                className="text-xs text-center mt-4"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Showing {filtered.length} of {totalMatches} — type to search for
                more
              </p>
            )}
          </>
        )}
      </div>

      {pickerState && (
        <VariantPickerModal
          product={pickerState.product}
          variants={pickerVariants}
          rooms={rooms}
          levels={levels}
          initialRoomId={pickerState.initialRoomId}
          onSelect={(variant, roomSelection) =>
            onAdd(pickerState.product, variant, roomSelection)
          }
          onClose={() => setPickerState(null)}
        />
      )}

      {customerDisplayState && (
        <CustomerDisplayModal
          item={customerDisplayState.item}
          isOpen={!!customerDisplayState}
          onClose={() => setCustomerDisplayState(null)}
          actionLabel="Add to Sale"
          onAction={(_item, variant) => {
            const activeCard = customerDisplayState.card;
            setCustomerDisplayState(null);
            if (variant) {
              const rawVariant = variantsByProduct
                .get(activeCard.product.id)
                ?.find((v) => v.id === variant.id);
              if (rawVariant && variant.quantity > 0) {
                onAdd(activeCard.product, rawVariant, {
                  roomId: activeCard.roomId,
                  roomName: activeCard.roomName,
                  maxQuantity: variant.quantity,
                });
                return;
              }
              setPickerState({
                product: activeCard.product,
                initialRoomId: activeCard.roomId,
              });
              return;
            }
            handleCardClick(activeCard);
          }}
        />
      )}
    </div>
  );
}
