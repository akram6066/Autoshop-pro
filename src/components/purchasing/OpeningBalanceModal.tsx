"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Modal } from "@/components/ui/Modal";
import { purchasingError, useAddOpeningBalance } from "@/hooks/usePurchasing";

interface Props {
  shopId: string | null;
  supplierId: string;
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Records money a supplier is already owed from BEFORE the shop used the app.
 * It does not create a purchase or any stock; it only adds to what is owed, and
 * normal supplier payments then pay it off.
 */
export function OpeningBalanceModal(props: Props) {
  return (
    <Modal isOpen={props.isOpen} onClose={props.onClose} title="Add old debt">
      {props.isOpen && <OpeningBalanceForm {...props} />}
    </Modal>
  );
}

function OpeningBalanceForm({ shopId, supplierId, onClose }: Props) {
  const add = useAddOpeningBalance(shopId);
  // One id per open dialog: a retry after a dropped connection cannot record the debt twice.
  const [entryId] = useState(() => crypto.randomUUID());
  const today = new Date().toISOString().slice(0, 10);
  const [amount, setAmount] = useState("");
  const [asOf, setAsOf] = useState(today);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) {
      setError("Enter the amount you owe, greater than zero.");
      return;
    }
    if (asOf > today) {
      setError("The date cannot be in the future.");
      return;
    }
    try {
      await add.mutateAsync({
        id: entryId,
        supplier_id: supplierId,
        amount: Math.round(n * 100) / 100,
        as_of: asOf,
        note: note.trim() || undefined,
      });
      toast.success("Old debt recorded.");
      onClose();
    } catch (err) {
      setError(
        purchasingError(err, "Could not record the old debt. Try again."),
      );
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
        Use this for money you already owed this supplier before you started
        using the app. It adds to what you owe, with no stock and no purchase.
        Pay it off with “Record payment”.
      </p>
      <div>
        <label className="block text-sm font-medium mb-1.5">
          Amount you owe <span style={{ color: "var(--color-danger)" }}>*</span>
        </label>
        <input
          className="input"
          type="number"
          inputMode="decimal"
          min="0.01"
          step="0.01"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          autoFocus
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1.5">
          Owed since (date)
        </label>
        <input
          className="input"
          type="date"
          max={today}
          value={asOf}
          onChange={(e) => setAsOf(e.target.value)}
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1.5">
          Note (optional)
        </label>
        <textarea
          className="input"
          rows={2}
          maxLength={1000}
          placeholder="e.g. Tyres delivered in March, invoice 4471"
          value={note}
          onChange={(e) => setNote(e.target.value)}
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
          disabled={add.isPending}
        >
          {add.isPending ? "Saving…" : "Add old debt"}
        </button>
      </div>
    </form>
  );
}
