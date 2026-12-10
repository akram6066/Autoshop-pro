"use client";

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useAuthStore, selectShops } from "@/stores/authStore";
import { SearchBar } from "@/components/ui/SearchBar";
import {
  CustomerDisplayModal,
  type CustomerDisplayItem,
} from "@/components/shop/CustomerDisplayModal";
import { SearchResultCard } from "./SearchResultCard";
import { useGlobalSearchData } from "./useGlobalSearch";
import { searchCatalog, type SearchHit } from "./searchCatalog";

const MAX_RESULTS = 50;

/** Header button + Ctrl/Cmd+K shortcut. The dialog (and its data) mounts only while open. */
export function GlobalSearch() {
  const [open, setOpen] = useState(false);
  const multiShop =
    useAuthStore(selectShops).filter((s) => s.role === "owner").length > 1;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      {/* Phone: icon. Tablet: icon + label. Desktop: wide, input-looking field. */}
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Search products"
        aria-keyshortcuts="Control+K Meta+K"
        title="Search products (Ctrl+K)"
        className="flex items-center gap-2 h-10 px-2.5 md:px-3 lg:w-full lg:max-w-md rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:border-[var(--color-brand-500)] transition-colors text-left"
      >
        <svg
          width="16"
          height="16"
          fill="none"
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="shrink-0"
        >
          <circle
            cx="11"
            cy="11"
            r="7"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M20 20l-3-3"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
        <span className="hidden md:inline lg:hidden text-sm">Search</span>
        <span className="hidden lg:inline flex-1 min-w-0 truncate text-sm text-[var(--color-ink-tertiary)]">
          {multiShop
            ? "Search parts, SKU or size across all shops…"
            : "Search parts, SKU or size…"}
        </span>
        <kbd className="hidden lg:inline shrink-0 text-[10px] px-1.5 py-0.5 rounded border border-[var(--color-border)] text-[var(--color-ink-tertiary)] font-sans">
          Ctrl K
        </kbd>
      </button>

      {open && <SearchDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function SearchDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const switchShop = useAuthStore((s) => s.switchShop);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [customerItem, setCustomerItem] = useState<CustomerDisplayItem | null>(
    null,
  );
  // POS only sells from the active shop, so the action is hidden for other shops.
  const [canSell, setCanSell] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);

  const {
    catalogs,
    otherShopCount,
    isLoadingActive,
    isLoadingOthers,
    othersFailed,
  } = useGlobalSearchData();

  // Esc closes (the customer modal handles its own Esc while it is on top).
  useEffect(() => {
    if (customerItem) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, customerItem]);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const { hits, total } = useMemo(() => {
    const all = catalogs.flatMap((c) => searchCatalog(c, deferredQuery));
    return { hits: all.slice(0, MAX_RESULTS), total: all.length };
  }, [catalogs, deferredQuery]);

  const hasQuery = deferredQuery.trim().length > 0;
  const multiShop = otherShopCount > 0;
  const stillLoading = isLoadingActive || isLoadingOthers;

  const showCustomer = useCallback((hit: SearchHit, vars = hit.variants) => {
    const { product: p, catalog } = hit;
    setCanSell(catalog.isActive);
    setCustomerItem({
      id: p.id,
      name: p.name,
      sku: p.sku,
      category: p.category,
      price: p.price,
      quantity: p.quantity,
      size: p.size,
      room_name: (p.room_id ? catalog.roomMap[p.room_id] : null) ?? "Main Room",
      variants: vars.map((v) => ({
        id: v.id,
        size: v.size,
        sku: v.sku,
        quantity: v.quantity,
        price: v.price,
      })),
    });
  }, []);

  async function openInShop(hit: SearchHit) {
    if (switchingTo) return;
    setSwitchingTo(hit.product.id);
    try {
      await switchShop(hit.catalog.shop);
      onClose();
      router.push(`/inventory/${hit.product.id}`);
      router.refresh();
    } catch {
      setSwitchingTo(null);
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center p-3 sm:pt-[10vh] bg-black/50"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search products"
        className="w-full max-w-2xl max-h-[85dvh] sm:max-h-[75vh] flex flex-col rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-0)] shadow-2xl"
      >
        <div className="p-4 border-b border-[var(--color-border-subtle)] shrink-0">
          <SearchBar
            value={query}
            onChange={setQuery}
            placeholder={
              multiShop
                ? "Search name, SKU, size or category across all your shops…"
                : "Search name, SKU, size or category…"
            }
            size="lg"
            autoFocus
          />
          <p className="mt-2 text-xs text-[var(--color-ink-tertiary)]">
            {multiShop
              ? `Searching this shop and ${otherShopCount} other shop${otherShopCount === 1 ? "" : "s"} you own`
              : "Find where a part is stored"}
          </p>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-3">
          {!hasQuery && (
            <p className="text-sm text-center py-10 text-[var(--color-ink-ghost)]">
              Start typing to find a part
            </p>
          )}

          {hasQuery && stillLoading && hits.length === 0 && (
            <p className="text-sm text-center py-10 text-[var(--color-ink-tertiary)]">
              Loading inventory…
            </p>
          )}

          {hasQuery && !stillLoading && hits.length === 0 && (
            <div className="text-center py-10">
              <p className="font-medium mb-1">No parts found</p>
              <p className="text-sm text-[var(--color-ink-tertiary)]">
                Try a different name, size or SKU
              </p>
            </div>
          )}

          {hits.map((hit) => (
            <SearchResultCard
              key={`${hit.catalog.shop.id}:${hit.product.id}`}
              product={hit.product}
              variants={hit.variants}
              hasVariants={hit.hasVariants}
              roomMap={hit.catalog.roomMap}
              otherShopName={
                hit.catalog.isActive ? undefined : hit.catalog.shop.name
              }
              onOpenShop={
                hit.catalog.isActive ? undefined : () => openInShop(hit)
              }
              openShopBusy={switchingTo === hit.product.id}
              onShowCustomer={(_, vars) => showCustomer(hit, vars)}
            />
          ))}

          {hasQuery && total > MAX_RESULTS && (
            <p className="text-xs text-center text-[var(--color-ink-tertiary)]">
              Showing the first {MAX_RESULTS} of {total} matches — refine your
              search.
            </p>
          )}

          {hasQuery && isLoadingOthers && hits.length > 0 && (
            <p className="text-xs text-center text-[var(--color-ink-tertiary)]">
              Still loading your other shops…
            </p>
          )}

          {othersFailed && (
            <p className="text-xs text-center text-[var(--color-warning)]">
              Couldn&apos;t load your other shops (offline?). Showing this shop
              only.
            </p>
          )}
        </div>
      </div>

      {customerItem && (
        <CustomerDisplayModal
          item={customerItem}
          isOpen
          onClose={() => setCustomerItem(null)}
          {...(canSell
            ? {
                actionLabel: "Sell in POS",
                onAction: () => {
                  onClose();
                  router.push("/pos");
                },
              }
            : {})}
        />
      )}
    </div>,
    document.body,
  );
}
