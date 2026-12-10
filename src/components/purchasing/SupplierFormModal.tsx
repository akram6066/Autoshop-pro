"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Modal } from "@/components/ui/Modal";
import {
  purchasingError,
  useSaveSupplier,
  useAddOpeningBalance,
  type Supplier,
} from "@/hooks/usePurchasing";

interface Props {
  shopId: string | null;
  supplier: Supplier | null; // null = create
  isOpen: boolean;
  onClose: () => void;
  onSaved?: (id: string) => void;
}

const FIELDS: Array<[keyof Supplier, string, string]> = [
  ["contact_person", "Contact person", "text"],
  ["phone", "Phone number", "tel"],
  ["email", "Email (optional)", "email"],
  ["address", "Business address (optional)", "text"],
  ["tax_pin", "Tax PIN (optional)", "text"],
];

export function SupplierFormModal(props: Props) {
  // Remount the form whenever the target changes so state starts fresh.
  return (
    <Modal
      isOpen={props.isOpen}
      onClose={props.onClose}
      title={props.supplier ? "Edit supplier" : "Add supplier"}
    >
      {props.isOpen && (
        <SupplierForm key={props.supplier?.id ?? "new"} {...props} />
      )}
    </Modal>
  );
}

function SupplierForm({ shopId, supplier, onClose, onSaved }: Props) {
  const save = useSaveSupplier(shopId);
  const addOpening = useAddOpeningBalance(shopId);
  // Created with the form so a retry of the second step cannot record the debt twice.
  const [openingId] = useState(() => crypto.randomUUID());
  const [opening, setOpening] = useState("");
  const [name, setName] = useState(supplier?.name ?? "");
  const [vals, setVals] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      FIELDS.map(([k]) => [k, (supplier?.[k] as string | null) ?? ""]),
    ),
  );
  const [notes, setNotes] = useState(supplier?.notes ?? "");
  const [active, setActive] = useState(supplier?.is_active ?? true);
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!name.trim()) {
      setError("Supplier name is required.");
      return;
    }
    const openingAmount = opening.trim() === "" ? 0 : Number(opening);
    if (!supplier && (!Number.isFinite(openingAmount) || openingAmount < 0)) {
      setError("Enter the amount owed as a number, or leave it empty.");
      return;
    }
    try {
      const id = await save.mutateAsync({
        id: supplier?.id,
        name: name.trim(),
        ...vals,
        notes,
        is_active: active,
      });
      if (!supplier && openingAmount > 0) {
        try {
          await addOpening.mutateAsync({
            id: openingId,
            supplier_id: id,
            amount: Math.round(openingAmount * 100) / 100,
            note: "Opening balance when the supplier was added",
          });
          toast.success("Supplier added, with the amount you owe.");
        } catch (err) {
          // The supplier exists; only the debt step failed. Say so plainly and where to fix it.
          toast.error(
            `Supplier added, but the amount owed was NOT recorded: ${purchasingError(err, "please try again")}. Open the supplier and use “Add old debt”.`,
            { duration: 12000 },
          );
        }
      } else {
        toast.success(supplier ? "Supplier updated." : "Supplier added.");
      }
      onSaved?.(id);
      onClose();
    } catch (err) {
      setError(purchasingError(err, "Could not save the supplier. Try again."));
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <label className="block text-sm font-medium mb-1.5">
          Supplier name <span style={{ color: "var(--color-danger)" }}>*</span>
        </label>
        <input
          className="input"
          value={name}
          maxLength={200}
          onChange={(e) => setName(e.target.value)}
          autoFocus
        />
      </div>
      {FIELDS.map(([k, label, type]) => (
        <div key={k}>
          <label className="block text-sm font-medium mb-1.5">{label}</label>
          <input
            className="input"
            type={type}
            value={vals[k]}
            onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))}
          />
        </div>
      ))}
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
      {!supplier && (
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Money you already owe this supplier (optional)
          </label>
          <input
            className="input"
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            placeholder="0"
            value={opening}
            onChange={(e) => setOpening(e.target.value)}
          />
          <p
            className="text-xs mt-1"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Old debt from before you used the app. It adds to what you owe, with
            no stock.
          </p>
        </div>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={active}
          onChange={(e) => setActive(e.target.checked)}
        />
        Active (inactive suppliers cannot receive new purchases)
      </label>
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
          disabled={save.isPending || addOpening.isPending}
        >
          {save.isPending || addOpening.isPending ? "Saving…" : "Save supplier"}
        </button>
      </div>
    </form>
  );
}
