"use client";

import { useMemo, type ComponentProps } from "react";
import { CartRow } from "@/components/pos/CartRow";
import { CustomerSelector } from "@/components/pos/CustomerSelector";
import { formatCurrency } from "@/lib/utils";
import type { PaymentMethod, Room } from "@/types/app";
import { CartItemList } from "./CartItemList";
import { DeliverySection } from "./DeliverySection";
import { CartSummary } from "./CartSummary";
import { PaymentMethodPicker } from "./PaymentMethodPicker";
import { PartialPaymentInput } from "./PartialPaymentInput";

type CartItem = ComponentProps<typeof CartRow>["item"];
type CustomerSelectorProps = ComponentProps<typeof CustomerSelector>;

interface Props {
  items: CartItem[];
  rooms?: Room[];
  total: number;
  grandTotal: number;
  onClear: () => void;
  onQtyChange: (productId: string, qty: number) => void;
  onRemove: (productId: string) => void;
  onPriceEdit: (productId: string, price: number, reason: string) => void;
  deliveryEnabled: boolean;
  deliveryAddress: string;
  deliveryFee: number;
  addressError: boolean;
  onDeliveryToggle: () => void;
  onDeliveryAddressChange: (v: string) => void;
  onDeliveryFeeChange: (v: number) => void;
  paymentMethod: PaymentMethod;
  onPaymentMethodChange: (m: PaymentMethod) => void;
  customers: CustomerSelectorProps["customers"];
  selectedCustomer: CustomerSelectorProps["selectedCustomer"];
  customerSearch: string;
  customerError: boolean;
  isCreatingCustomer: boolean;
  onCustomerSearchChange: (v: string) => void;
  onCustomerSelect: CustomerSelectorProps["onSelect"];
  onCustomerClear: () => void;
  onCreateAndSelect: (name: string) => void;
  amountPaid: number;
  amountPaidError: boolean;
  onAmountPaidChange: (v: number) => void;
  saleDate: string;
  onSaleDateChange: (v: string) => void;
  isSaving: boolean;
  onCheckout: () => void;
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}

export function CartPanel({
  items,
  rooms = [],
  total,
  grandTotal,
  onClear,
  onQtyChange,
  onRemove,
  onPriceEdit,
  deliveryEnabled,
  deliveryAddress,
  deliveryFee,
  addressError,
  onDeliveryToggle,
  onDeliveryAddressChange,
  onDeliveryFeeChange,
  paymentMethod,
  onPaymentMethodChange,
  customers,
  selectedCustomer,
  customerSearch,
  customerError,
  isCreatingCustomer,
  onCustomerSearchChange,
  onCustomerSelect,
  onCustomerClear,
  onCreateAndSelect,
  amountPaid,
  amountPaidError,
  onAmountPaidChange,
  saleDate,
  onSaleDateChange,
  isSaving,
  onCheckout,
  mobileOpen = false,
  onMobileClose,
}: Props) {
  return (
    <>
      {/* Mobile backdrop */}
      {mobileOpen && (
        <div
          className="sm:hidden fixed inset-0 z-40"
          style={{ background: "oklch(0% 0 0 / 45%)" }}
          onClick={onMobileClose}
        />
      )}

      <div
        className={
          mobileOpen
            ? "flex fixed inset-x-0 bottom-0 z-50 flex-col overflow-y-auto card p-0 flex-shrink-0 sm:static sm:flex sm:w-80 sm:max-h-full sm:z-auto"
            : "hidden sm:flex sm:w-80 flex-col card p-0 overflow-y-auto flex-shrink-0"
        }
        style={
          mobileOpen
            ? {
                maxHeight: "85vh",
                borderBottomLeftRadius: 0,
                borderBottomRightRadius: 0,
              }
            : undefined
        }
      >
        {/* Drag handle — mobile only */}
        {mobileOpen && (
          <div className="sm:hidden flex justify-center pt-2.5 pb-1 flex-shrink-0">
            <div
              className="w-10 h-1 rounded-full"
              style={{ background: "var(--color-border)" }}
            />
          </div>
        )}

        <div
          className="px-4 py-3 flex items-center justify-between flex-shrink-0"
          style={{ borderBottom: "1px solid var(--color-border)" }}
        >
          <h2
            className="font-medium"
            style={{ color: "var(--color-ink-primary)" }}
          >
            Cart
            {items.length > 0 && (
              <span
                className="ml-2 text-sm font-normal"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                {items.length} item{items.length !== 1 ? "s" : ""}
              </span>
            )}
          </h2>
          <div className="flex items-center gap-2">
            {items.length > 0 && (
              <button
                type="button"
                onClick={onClear}
                className="text-xs"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Clear all
              </button>
            )}
            {mobileOpen && (
              <button
                type="button"
                onClick={onMobileClose}
                className="sm:hidden btn btn-ghost btn-sm btn-icon"
                aria-label="Close cart"
              >
                <svg width="14" height="14" fill="none" viewBox="0 0 24 24">
                  <path
                    d="M18 6L6 18M6 6l12 12"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* min-h keeps at least one full row visible; on short screens the whole panel scrolls. */}
        <div className="min-h-[10.5rem] flex-1 overflow-y-auto px-4">
          <CartItemList
            items={items}
            roomMap={useMemo(
              () => new Map(rooms.map((r) => [r.id, r.name])),
              [rooms],
            )}
            onQtyChange={onQtyChange}
            onRemove={onRemove}
            onPriceEdit={onPriceEdit}
          />
        </div>

        {items.length > 0 && (
          <div
            className="p-4"
            style={{ borderTop: "1px solid var(--color-border)" }}
          >
            <DeliverySection
              enabled={deliveryEnabled}
              address={deliveryAddress}
              fee={deliveryFee}
              addressError={addressError}
              onToggle={onDeliveryToggle}
              onAddressChange={onDeliveryAddressChange}
              onFeeChange={onDeliveryFeeChange}
            />
            <CartSummary
              subtotal={total}
              deliveryFee={deliveryFee}
              grandTotal={grandTotal}
              showBreakdown={deliveryEnabled && deliveryFee > 0}
            />
            <PaymentMethodPicker
              value={paymentMethod}
              onChange={onPaymentMethodChange}
            />

            {(paymentMethod === "credit" || paymentMethod === "partial") && (
              <div className="mb-3">
                <CustomerSelector
                  customers={customers}
                  selectedCustomer={selectedCustomer}
                  search={customerSearch}
                  onSearchChange={onCustomerSearchChange}
                  onSelect={onCustomerSelect}
                  onClear={onCustomerClear}
                  onCreateAndSelect={onCreateAndSelect}
                  isCreating={isCreatingCustomer}
                  error={customerError}
                />
              </div>
            )}

            {paymentMethod === "partial" && (
              <PartialPaymentInput
                amountPaid={amountPaid}
                grandTotal={grandTotal}
                error={amountPaidError}
                onChange={onAmountPaidChange}
              />
            )}

            <div className="mb-4">
              <label
                className="block text-xs font-medium mb-1"
                style={{ color: "var(--color-ink-secondary)" }}
              >
                Sale Date (Optional Backdate)
              </label>
              <input
                type="date"
                value={saleDate}
                max={new Date().toISOString().split("T")[0]}
                onChange={(e) => onSaleDateChange(e.target.value)}
                className="input input-sm w-full"
              />
              <p
                className="text-[10px] mt-1"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Leave empty for today
              </p>
            </div>

            <button
              type="button"
              onClick={onCheckout}
              disabled={isSaving}
              className="btn btn-primary w-full"
            >
              {isSaving
                ? "Processing…"
                : `Charge ${formatCurrency(grandTotal)}`}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
