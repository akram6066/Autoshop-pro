"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Modal } from "@/components/ui/Modal";
import { formatCurrency } from "@/lib/utils";
import {
  purchasingError,
  useRecordSupplierPayment,
} from "@/hooks/usePurchasing";

interface Props {
  shopId: string | null;
  supplierId: string;
  purchaseId?: string | null;
  /** What is still owed on the purchase / account; pre-fills "pay in full". */
  owed: number;
  /** Shown above the amount, e.g. the supplier name or "Pay in advance". */
  heading?: string;
  isOpen: boolean;
  onClose: () => void;
}

const METHODS: Array<[string, string]> = [
  ["cash", "Cash"],
  ["mpesa", "M-Pesa"],
  ["bank", "Bank transfer"],
  ["cheque", "Cheque"],
  ["other", "Other"],
];

export function PaymentModal(props: Props) {
  return (
    <Modal
      isOpen={props.isOpen}
      onClose={props.onClose}
      title="Record supplier payment"
    >
      {props.isOpen && <PaymentForm {...props} />}
    </Modal>
  );
}

function PaymentForm({
  shopId,
  supplierId,
  purchaseId,
  owed,
  heading,
  onClose,
}: Props) {
  const pay = useRecordSupplierPayment(shopId);
  // One id per open dialog: a retry after a dropped connection cannot double-pay.
  const [paymentId] = useState(() => crypto.randomUUID());
  const [amount, setAmount] = useState(owed > 0 ? String(owed) : "");
  const entered = Number(amount);
  const validAmount = Number.isFinite(entered) && entered > 0;
  const remaining = validAmount
    ? Math.round((owed - entered) * 100) / 100
    : owed;
  const isFull = validAmount && Math.abs(entered - owed) < 0.005;
  const [method, setMethod] = useState("cash");
  const [paidOn, setPaidOn] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) {
      setError("Enter an amount greater than zero.");
      return;
    }
    if (n > owed) {
      setError(`That is more than the ${formatCurrency(owed)} still owed.`);
      return;
    }
    try {
      await pay.mutateAsync({
        id: paymentId,
        supplier_id: supplierId,
        purchase_id: purchaseId ?? null,
        amount: Math.round(n * 100) / 100,
        paid_on: paidOn,
        method,
        reference,
        notes,
      });
      toast.success("Payment recorded.");
      onClose();
    } catch (err) {
      setError(
        purchasingError(err, "Could not record the payment. Try again."),
      );
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      {heading && <p className="text-sm font-medium">{heading}</p>}
      <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
        Still owed: <strong>{formatCurrency(owed)}</strong>
      </p>
      <div>
        <label className="block text-sm font-medium mb-1.5">Amount (KES)</label>
        <input
          className="input"
          type="number"
          min={0}
          step="0.01"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          autoFocus
        />
        <div className="flex flex-wrap gap-2 mt-1.5">
          <button
            type="button"
            className={`btn btn-sm ${isFull ? "btn-primary" : "btn-secondary"}`}
            onClick={() => setAmount(String(owed))}
          >
            Pay in full ({formatCurrency(owed)})
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() =>
              setAmount(String(Math.round((owed / 2) * 100) / 100))
            }
          >
            Pay half
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setAmount("")}
          >
            Pay part: type amount
          </button>
        </div>
        {validAmount && (
          <p
            className="text-xs mt-1.5"
            style={{
              color:
                remaining < 0
                  ? "var(--color-danger)"
                  : "var(--color-ink-tertiary)",
            }}
          >
            {remaining < 0
              ? `That is ${formatCurrency(-remaining)} more than is owed.`
              : isFull
                ? "This pays it off in full."
                : `Partial payment. Still owed after this: ${formatCurrency(remaining)}.`}
          </p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium mb-1.5">Method</label>
          <select
            className="input"
            value={method}
            onChange={(e) => setMethod(e.target.value)}
          >
            {METHODS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">Date</label>
          <input
            className="input"
            type="date"
            value={paidOn}
            onChange={(e) => setPaidOn(e.target.value)}
          />
        </div>
      </div>
      <div>
        <label className="block text-sm font-medium mb-1.5">
          Transaction reference (optional)
        </label>
        <input
          className="input"
          maxLength={100}
          value={reference}
          onChange={(e) => setReference(e.target.value)}
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1.5">
          Notes (optional)
        </label>
        <textarea
          className="input"
          rows={2}
          maxLength={1000}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>
      {error && (
        <p
          className="text-sm"
          role="alert"
          style={{ color: "var(--color-danger)" }}
        >
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={pay.isPending || !validAmount || remaining < 0}
        >
          {pay.isPending
            ? "Saving…"
            : validAmount
              ? `Pay ${formatCurrency(entered)}`
              : "Record payment"}
        </button>
      </div>
    </form>
  );
}
