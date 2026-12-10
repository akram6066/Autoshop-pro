"use client";

import { useEffect, useState } from "react";
import { useDeleteCustomer } from "@/hooks/useCustomers";
import { formatCurrency } from "@/lib/utils";
import { friendlyError } from "@/lib/api/errors";
import type { Customer } from "@/types/app";

interface Props {
  customer: Customer;
  shopId: string;
  onClose: () => void;
  onDeleted?: () => void;
}

export function DeleteCustomerModal({
  customer,
  shopId,
  onClose,
  onDeleted,
}: Props) {
  const { mutateAsync: deleteCustomer, isPending } = useDeleteCustomer();
  const [error, setError] = useState("");

  const isInDebt = customer.balance < 0;
  const debtAmount = Math.abs(customer.balance);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !isPending) onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, isPending]);

  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, []);

  async function handleDelete() {
    setError("");
    try {
      await deleteCustomer({ shopId, customerId: customer.id });
      onDeleted?.();
      onClose();
    } catch (err: unknown) {
      setError(friendlyError(err, "Failed to delete customer"));
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-customer-title"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.6)" }}
      onClick={() => !isPending && onClose()}
    >
      <div
        className="w-full max-w-sm p-6 rounded-2xl"
        style={{
          background: "var(--color-popup-bg, #ffffff)",
          border: "1px solid var(--color-border)",
          boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 mb-3">
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center text-red-600 bg-red-100 dark:bg-red-950/40 font-bold shrink-0"
            aria-hidden="true"
          >
            <svg
              width="20"
              height="20"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
              />
            </svg>
          </div>
          <div>
            <h2
              id="delete-customer-title"
              className="text-lg font-semibold"
              style={{ color: "var(--color-ink-primary)" }}
            >
              Delete customer?
            </h2>
            <p
              className="text-xs truncate font-medium"
              style={{ color: "var(--color-ink-secondary)" }}
            >
              {customer.name} {customer.phone ? `(${customer.phone})` : ""}
            </p>
          </div>
        </div>

        {isInDebt && (
          <div
            className="p-3 mb-4 rounded-xl text-xs space-y-1"
            style={{
              background: "var(--color-danger-light, #fee2e2)",
              color: "var(--color-danger, #dc2626)",
              border: "1px solid rgba(220, 38, 38, 0.2)",
            }}
          >
            <p className="font-semibold flex items-center gap-1.5">
              <span>⚠️</span> Outstanding Debt Warning
            </p>
            <p>
              This customer currently owes{" "}
              <strong>{formatCurrency(debtAmount)}</strong>. Deleting them will
              remove their customer account.
            </p>
          </div>
        )}

        <p
          className="text-sm mb-5"
          style={{ color: "var(--color-ink-secondary)" }}
        >
          Historical sales records will remain preserved in your shop&apos;s
          revenue and analytics reports with the customer unlinked. This cannot
          be undone.
        </p>

        {error && (
          <p
            className="text-xs mb-3 font-medium"
            style={{ color: "var(--color-danger)" }}
          >
            {error}
          </p>
        )}

        <div className="flex gap-3">
          <button
            type="button"
            onClick={handleDelete}
            disabled={isPending}
            className="btn btn-sm flex-1"
            style={{
              background: "var(--color-danger)",
              color: "#fff",
              opacity: isPending ? 0.7 : 1,
            }}
          >
            {isPending ? "Deleting…" : "Delete customer"}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="btn btn-secondary btn-sm flex-1"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
