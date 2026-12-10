"use client";

import { useEffect, useMemo, useState } from "react";
import { formatCurrency } from "@/lib/utils";
import type { LevelRow } from "@/hooks/useInventoryLevels";
import { isUnpriced } from "@/lib/pos/unpriced";
import { UnpricedBadge } from "@/components/pos/UnpricedBadge";
import type { Product, ProductVariant, Room } from "@/types/app";

export interface VariantRoomSelection {
  roomId: string | null;
  roomName: string | null;
  maxQuantity: number;
}

interface Props {
  product: Product;
  variants: ProductVariant[];
  rooms?: Room[];
  levels?: LevelRow[];
  initialRoomId?: string | null;
  onSelect: (
    variant: ProductVariant,
    roomSelection: VariantRoomSelection,
  ) => void;
  onClose: () => void;
}

export function VariantPickerModal({
  product,
  variants,
  rooms = [],
  levels = [],
  initialRoomId = null,
  onSelect,
  onClose,
}: Props) {
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const roomMap = useMemo(
    () => new Map(rooms.map((r) => [r.id, r.name])),
    [rooms],
  );

  const productLevels = useMemo(
    () => levels.filter((l) => l.product_id === product.id),
    [levels, product.id],
  );

  const availableRooms = useMemo(() => {
    if (roomMap.size === 0) return [];

    if (productLevels.length > 0) {
      const qtyByRoom = new Map<string, number>();
      for (const l of productLevels) {
        if (!roomMap.has(l.room_id)) continue;
        qtyByRoom.set(l.room_id, (qtyByRoom.get(l.room_id) ?? 0) + l.quantity);
      }

      const inStockRooms = Array.from(qtyByRoom.entries())
        .filter(([, qty]) => qty > 0)
        .map(([roomId, quantity]) => ({
          roomId,
          roomName: roomMap.get(roomId)!,
          quantity,
        }))
        .sort((a, b) => b.quantity - a.quantity);

      if (
        initialRoomId &&
        roomMap.has(initialRoomId) &&
        !inStockRooms.some((r) => r.roomId === initialRoomId)
      ) {
        inStockRooms.unshift({
          roomId: initialRoomId,
          roomName: roomMap.get(initialRoomId)!,
          quantity: qtyByRoom.get(initialRoomId) ?? 0,
        });
      }

      if (inStockRooms.length > 0) return inStockRooms;

      if (product.room_id && roomMap.has(product.room_id)) {
        return [
          {
            roomId: product.room_id,
            roomName: roomMap.get(product.room_id)!,
            quantity: 0,
          },
        ];
      }

      return Array.from(qtyByRoom.keys()).map((roomId) => ({
        roomId,
        roomName: roomMap.get(roomId)!,
        quantity: 0,
      }));
    }

    // Legacy/offline fallback when no inventory_levels rows exist for this product
    const fallbackRoomId = initialRoomId ?? product.room_id;
    if (fallbackRoomId && roomMap.has(fallbackRoomId)) {
      const totalVarQty = variants.reduce(
        (sum, v) => sum + Math.max(0, v.quantity),
        0,
      );
      return [
        {
          roomId: fallbackRoomId,
          roomName: roomMap.get(fallbackRoomId)!,
          quantity:
            product.room_id && fallbackRoomId !== product.room_id
              ? 0
              : totalVarQty,
        },
      ];
    }

    return [];
  }, [productLevels, roomMap, initialRoomId, product.room_id, variants]);

  const defaultRoomId =
    initialRoomId && roomMap.has(initialRoomId)
      ? initialRoomId
      : (availableRooms[0]?.roomId ?? product.room_id ?? null);

  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
    defaultRoomId,
  );

  const effectiveRoomId =
    selectedRoomId &&
    (availableRooms.length === 0 ||
      availableRooms.some((r) => r.roomId === selectedRoomId))
      ? selectedRoomId
      : defaultRoomId;

  const effectiveRoomName = effectiveRoomId
    ? (roomMap.get(effectiveRoomId) ?? null)
    : null;

  const getVariantRoomQty = (variant: ProductVariant): number => {
    if (productLevels.length > 0) {
      if (!effectiveRoomId) return 0;
      return productLevels
        .filter(
          (l) => l.room_id === effectiveRoomId && l.variant_id === variant.id,
        )
        .reduce((sum, l) => sum + Math.max(0, l.quantity), 0);
    }

    // Fallback when no level rows exist for this product
    if (
      effectiveRoomId &&
      product.room_id &&
      effectiveRoomId !== product.room_id
    ) {
      return 0;
    }
    return Math.max(0, variant.quantity);
  };

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40"
        style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(2px)" }}
        onClick={onClose}
      />

      {/* Modal */}
      <div className="fixed inset-x-4 top-1/2 z-50 mx-auto max-w-sm -translate-y-1/2">
        <div
          className="overflow-hidden rounded-2xl"
          style={{
            background: "var(--color-popup-bg, #ffffff)",
            border: "1px solid var(--color-border)",
            boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
          }}
        >
          {/* Header */}
          <div
            className="flex items-center justify-between p-4"
            style={{ borderBottom: "1px solid var(--color-surface-2)" }}
          >
            <div>
              <p
                className="text-xs"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Select size
                {effectiveRoomName && availableRooms.length <= 1
                  ? ` · ${effectiveRoomName}`
                  : ""}
              </p>
              <h2
                className="text-base font-semibold"
                style={{ color: "var(--color-ink-primary)" }}
              >
                {product.name}
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="btn-icon"
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          {/* Room selector when product holds variant stock in multiple locations */}
          {availableRooms.length > 1 && (
            <div
              className="px-4 py-3 flex flex-col gap-1.5"
              style={{ borderBottom: "1px solid var(--color-surface-2)" }}
            >
              <p
                className="text-[11px] font-semibold uppercase tracking-wider"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Sell from location
              </p>
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label="Select location"
              >
                {availableRooms.map((rm) => {
                  const active = rm.roomId === effectiveRoomId;
                  return (
                    <button
                      key={rm.roomId}
                      type="button"
                      onClick={() => setSelectedRoomId(rm.roomId)}
                      aria-pressed={active}
                      className="px-2.5 py-1 rounded-lg text-xs font-medium transition-colors"
                      style={{
                        background: active
                          ? "var(--color-brand-500)"
                          : "var(--color-surface-1)",
                        color: active ? "#ffffff" : "var(--color-ink-primary)",
                        border: `1px solid ${
                          active
                            ? "var(--color-brand-600)"
                            : "var(--color-border-input)"
                        }`,
                      }}
                    >
                      {rm.roomName} · {rm.quantity}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Size grid */}
          <div className="p-4 grid grid-cols-2 gap-3">
            {variants.map((v) => {
              const roomQty = getVariantRoomQty(v);
              const inStock = roomQty > 0;
              return (
                <button
                  key={v.id}
                  type="button"
                  disabled={!inStock}
                  onClick={() => {
                    onSelect(v, {
                      roomId: effectiveRoomId,
                      roomName: effectiveRoomName,
                      maxQuantity: roomQty,
                    });
                    onClose();
                  }}
                  className="text-left rounded-xl px-4 py-3 transition-colors"
                  style={{
                    border: `1px solid ${inStock ? "var(--color-border-input)" : "var(--color-surface-2)"}`,
                    background: inStock
                      ? "var(--color-surface-0)"
                      : "var(--color-surface-1)",
                    opacity: inStock ? 1 : 0.5,
                    cursor: inStock ? "pointer" : "not-allowed",
                  }}
                  onMouseEnter={(e) => {
                    if (inStock)
                      e.currentTarget.style.background =
                        "var(--color-surface-1)";
                  }}
                  onMouseLeave={(e) => {
                    if (inStock)
                      e.currentTarget.style.background =
                        "var(--color-surface-0)";
                  }}
                >
                  <p
                    className="font-semibold text-sm mb-1"
                    style={{ color: "var(--color-ink-primary)" }}
                  >
                    {v.size}
                  </p>
                  <p
                    className="text-xs font-medium"
                    style={{ color: "var(--color-brand-600)" }}
                  >
                    {formatCurrency(v.price)}
                  </p>
                  {isUnpriced(v.price) && <UnpricedBadge />}
                  <p
                    className="text-xs mt-0.5"
                    style={{
                      color: inStock
                        ? "var(--color-ink-tertiary)"
                        : "var(--color-danger)",
                    }}
                  >
                    {inStock ? `${roomQty} in stock` : "Out of stock"}
                  </p>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
