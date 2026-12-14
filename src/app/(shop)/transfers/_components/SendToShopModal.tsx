"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useSidebarInset } from "@/hooks/useSidebarInset";
import {
  CustomSelect,
  Field,
} from "@/app/(shop)/inventory/_components/TransferModal";
import { SearchBar } from "@/components/ui/SearchBar";
import { useProducts } from "@/hooks/useProducts";
import { useRooms } from "@/hooks/useRooms";
import { useShopVariants } from "@/hooks/useVariants";
import { useInventoryLevels } from "@/hooks/useInventoryLevels";
import {
  useRequestShopTransfer,
  type TransferDestination,
} from "@/hooks/useShopTransferRequests";

interface Option {
  key: string;
  productId: string;
  variantId: string | null;
  roomId: string;
  label: string;
  detail: string;
  quantity: number;
}

/**
 * Sends a stock request to another shop of the same owner. Nothing moves until that
 * shop approves; the sender sees the request under "Sent" and can cancel it.
 */
export function SendToShopModal({
  shopId,
  destinations,
  onClose,
}: {
  shopId: string;
  destinations: TransferDestination[];
  onClose: () => void;
}) {
  const { data: products = [] } = useProducts(shopId);
  const { data: rooms = [] } = useRooms(shopId);
  const { data: variants = [] } = useShopVariants(shopId);
  const { data: levels = [] } = useInventoryLevels(shopId);
  const { mutateAsync: send, isPending } = useRequestShopTransfer();

  const [search, setSearch] = useState("");
  const [pickedKey, setPickedKey] = useState("");
  const [destShopId, setDestShopId] = useState(destinations[0]?.id ?? "");
  const [qty, setQty] = useState("1");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const sidebarRight = useSidebarInset();

  const options = useMemo<Option[]>(() => {
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const roomName = new Map(rooms.map((r) => [r.id, r.name]));
    const out: Option[] = [];
    for (const l of levels) {
      if (l.quantity <= 0) continue;
      const p = productById.get(l.product_id);
      if (!p || p.is_archived) continue;
      const v = l.variant_id ? variantById.get(l.variant_id) : undefined;
      const size = v?.size ?? p.size;
      out.push({
        key: `${l.product_id}|${l.variant_id ?? ""}|${l.room_id}`,
        productId: l.product_id,
        variantId: l.variant_id ?? null,
        roomId: l.room_id,
        label: `${p.name}${size ? ` · ${size}` : ""}`,
        detail: `${v?.sku || p.sku} · ${roomName.get(l.room_id) ?? "Location"}`,
        quantity: l.quantity,
      });
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }, [products, variants, rooms, levels]);

  const shown = useMemo(() => {
    const terms = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const list = terms.length
      ? options.filter((o) =>
          terms.every((t) =>
            `${o.label} ${o.detail}`.toLowerCase().includes(t),
          ),
        )
      : options;
    return list.slice(0, 40);
  }, [options, search]);

  const picked = options.find((o) => o.key === pickedKey) ?? null;
  const qtyNum = Number(qty);
  const qtyValid =
    Number.isInteger(qtyNum) &&
    qtyNum > 0 &&
    (picked ? qtyNum <= picked.quantity : true);
  const canSubmit = !!picked && !!destShopId && qtyValid && !isPending;

  async function submit() {
    if (!picked || !canSubmit) return;
    setError("");
    try {
      await send({
        requestId: crypto.randomUUID(),
        sourceProductId: picked.productId,
        variantId: picked.variantId,
        fromRoomId: picked.roomId,
        destShopId,
        quantity: qtyNum,
        reason: reason.trim(),
      });
      toast.success("Request sent. The other shop must approve it.");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send the request.");
    }
  }

  const destName = destinations.find((d) => d.id === destShopId)?.name ?? "";
  const summary = `Asks ${destName || "…"} to receive ${
    picked && qtyValid ? qtyNum : "…"
  } of ${picked ? picked.label : "…"}. Nothing leaves your stock until they approve, and you can cancel while it is waiting.`;

  const stepBadge =
    "flex items-center justify-center w-6 h-6 rounded-full bg-[var(--color-brand-100)] text-[var(--color-brand-700)] dark:bg-[var(--color-brand-900)] dark:text-[var(--color-brand-300)] text-xs font-semibold";

  return (
    <>
      <div
        className="fixed inset-0 bg-black/60 z-40 backdrop-blur-sm"
        onClick={onClose}
      />
      <div
        style={sidebarRight ? { paddingLeft: sidebarRight + 32 } : undefined}
        className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 lg:pr-8 pointer-events-none"
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Send stock to another shop"
          className="w-full max-w-3xl flex flex-col pointer-events-auto rounded-2xl max-h-full"
          style={{
            background: "var(--color-popup-bg, #ffffff)",
            border: "1px solid var(--color-border)",
            boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
          }}
        >
          {/* Header */}
          <div className="px-6 py-5 border-b border-[var(--color-border-subtle)] flex items-start justify-between shrink-0">
            <div>
              <h2 className="text-xl font-semibold text-[var(--color-ink-primary)]">
                Transfer Stock
              </h2>
              <p className="text-sm mt-1 text-[var(--color-ink-tertiary)]">
                Send stock to another shop you own. The receiving shop approves
                it first.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-2 -mr-2 text-[var(--color-ink-ghost)] hover:text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)] rounded-full transition-colors"
              aria-label="Close"
            >
              <svg
                width="20"
                height="20"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          </div>

          {/* Form content */}
          <div className="p-6 overflow-y-auto">
            <form
              id="send-to-shop-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
              className="space-y-8"
            >
              <div className="grid grid-cols-1 md:grid-cols-2 gap-8 md:gap-10">
                {/* Source */}
                <div className="space-y-5">
                  <div className="flex items-center gap-2 pb-2 border-b border-[var(--color-border-subtle)]">
                    <span className={stepBadge}>1</span>
                    <h3 className="font-semibold text-[var(--color-ink-secondary)] tracking-tight">
                      Source
                    </h3>
                  </div>

                  <Field label="Product">
                    <SearchBar
                      value={search}
                      onChange={setSearch}
                      placeholder="Search product, size, SKU or location…"
                    />
                    <ul
                      className="mt-2 max-h-44 overflow-y-auto rounded-lg divide-y"
                      style={{ border: "1px solid var(--color-border)" }}
                    >
                      {shown.length === 0 && (
                        <li className="p-3 text-xs text-[var(--color-ink-tertiary)]">
                          No products with stock found.
                        </li>
                      )}
                      {shown.map((o) => (
                        <li key={o.key}>
                          <button
                            type="button"
                            onClick={() => setPickedKey(o.key)}
                            aria-pressed={pickedKey === o.key}
                            className={`w-full text-left px-3 py-2 flex items-center justify-between gap-3 text-sm ${
                              pickedKey === o.key
                                ? "bg-[var(--color-brand-50)] text-[var(--color-brand-600)]"
                                : "hover:bg-[var(--color-surface-2)]"
                            }`}
                          >
                            <span className="min-w-0">
                              <span className="block font-medium truncate">
                                {o.label}
                              </span>
                              <span className="block text-[11px] truncate text-[var(--color-ink-tertiary)]">
                                {o.detail}
                              </span>
                            </span>
                            <span className="text-xs tabular-nums whitespace-nowrap">
                              {o.quantity} in stock
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </Field>

                  <Field
                    label="Quantity"
                    hint={picked ? `Max ${picked.quantity}` : undefined}
                  >
                    <input
                      type="number"
                      min={1}
                      max={picked?.quantity}
                      step={1}
                      inputMode="numeric"
                      className="input w-full"
                      value={qty}
                      onChange={(e) => setQty(e.target.value)}
                      required
                    />
                  </Field>
                </div>

                {/* Destination */}
                <div className="space-y-5">
                  <div className="flex items-center gap-2 pb-2 border-b border-[var(--color-border-subtle)]">
                    <span className={stepBadge}>2</span>
                    <h3 className="font-semibold text-[var(--color-ink-secondary)] tracking-tight">
                      Destination
                    </h3>
                  </div>

                  <Field
                    label="To Shop"
                    hint="The receiving shop chooses the location when it approves."
                  >
                    <CustomSelect
                      value={destShopId}
                      onChange={setDestShopId}
                      placeholder="Choose a shop"
                      options={destinations.map((d) => ({
                        value: d.id,
                        label: d.name,
                      }))}
                    />
                  </Field>

                  <Field label="Reason (Optional)">
                    <input
                      type="text"
                      className="input w-full"
                      maxLength={500}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="e.g. Branch is running low"
                    />
                  </Field>
                </div>
              </div>
            </form>

            {/* Summary box */}
            <div
              className="mt-8 rounded-xl p-4 flex gap-3 items-start"
              style={{
                background: "var(--color-surface-2)",
                border: "1px solid var(--color-border-subtle)",
              }}
            >
              <div className="mt-0.5 text-[var(--color-brand-600)] dark:text-[var(--color-brand-400)] shrink-0">
                <svg
                  width="20"
                  height="20"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              </div>
              <div className="text-sm text-[var(--color-ink-secondary)] space-y-2 flex-1 min-w-0">
                <p className="font-semibold text-[var(--color-ink-primary)]">
                  Cross-Shop Transfer Request
                </p>
                <p>{summary}</p>
                {picked && !qtyValid && (
                  <p
                    className="text-xs font-medium"
                    style={{ color: "var(--color-danger)" }}
                  >
                    Enter a whole number between 1 and {picked.quantity}.
                  </p>
                )}
                {error && (
                  <p
                    className="text-xs font-medium"
                    style={{ color: "var(--color-danger)" }}
                  >
                    {error}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Footer actions */}
          <div className="px-6 py-5 border-t border-[var(--color-border-subtle)] bg-[var(--color-surface-1)] flex items-center justify-end gap-3 shrink-0 rounded-b-2xl">
            <button
              type="button"
              onClick={onClose}
              className="btn btn-secondary px-5 py-2.5 rounded-lg font-medium"
              disabled={isPending}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="send-to-shop-form"
              className="btn btn-primary px-6 py-2.5 rounded-lg font-medium shadow-sm hover:shadow-md transition-all flex items-center gap-2"
              disabled={!canSubmit}
            >
              {isPending ? "Sending…" : "Send Request"}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
