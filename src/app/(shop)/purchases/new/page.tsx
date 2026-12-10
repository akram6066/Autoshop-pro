"use client";

import { Suspense, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { useProducts } from "@/hooks/useProducts";
import { useShopVariants } from "@/hooks/useVariants";
import { useRooms } from "@/hooks/useRooms";
import { useInventoryLevels } from "@/hooks/useInventoryLevels";
import {
  purchasingError,
  usePurchaseDetail,
  useSavePurchase,
  useSuppliers,
  useSupplierLastCosts,
  type PurchaseItemInput,
} from "@/hooks/usePurchasing";
import { SupplierFormModal } from "@/components/purchasing/SupplierFormModal";
import { ProductPicker } from "@/components/purchasing/ProductPicker";
import {
  BulkLinesModal,
  type BulkLine,
} from "@/components/purchasing/BulkLinesModal";
import {
  buildPickerOptions,
  findAnyDuplicate,
  findDuplicateLine,
  optionKey,
  type PickerOption,
} from "@/lib/purchasing/productPicker";
import { formatCurrency } from "@/lib/utils";

interface Line {
  key: string;
  product_id: string;
  variant_id: string;
  quantity: string;
  unit_cost: string;
  discount: string;
}

const newLine = (): Line => ({
  key: crypto.randomUUID(),
  product_id: "",
  variant_id: "",
  quantity: "1",
  unit_cost: "",
  discount: "",
});
const n = (s: string) => (s.trim() === "" ? 0 : Number(s));

export default function NewPurchasePage() {
  return (
    <Suspense
      fallback={<div className="card p-8 text-center text-sm">Loading…</div>}
    >
      <PurchaseFormLoader />
    </Suspense>
  );
}

/** Loads the purchase being edited (if any) before mounting the form, so the
 *  form can initialise its state from it without effects. */
function PurchaseFormLoader() {
  const editId = useSearchParams().get("edit");
  const shopId = useAuthStore(selectShopId);
  const detail = usePurchaseDetail(shopId, editId);
  if (editId && detail.isLoading) {
    return (
      <div className="card p-8 text-center text-sm">Loading purchase…</div>
    );
  }
  if (editId && detail.isError) {
    return (
      <div className="card p-8 text-center text-sm" role="alert">
        Could not load this purchase.
      </div>
    );
  }
  return <PurchaseForm key={editId ?? "new"} existing={detail.data ?? null} />;
}

function PurchaseForm({
  existing,
}: {
  existing: ReturnType<typeof usePurchaseDetail>["data"] | null;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const shopId = useAuthStore(selectShopId);
  const { data: suppliers = [] } = useSuppliers(shopId);
  const { data: products = [] } = useProducts(shopId);
  const { data: variants = [] } = useShopVariants(shopId);
  const { data: rooms = [] } = useRooms(shopId);
  const { data: levels = [] } = useInventoryLevels(shopId);
  const save = useSavePurchase(shopId);

  const editable =
    !existing || ["draft", "ordered"].includes(existing.purchase.status);

  const [supplierId, setSupplierId] = useState(
    existing?.purchase.supplier_id ?? params.get("supplier") ?? "",
  );
  const [reference, setReference] = useState(
    existing?.purchase.reference ?? "",
  );
  const [date, setDate] = useState(
    existing?.purchase.purchase_date ?? new Date().toISOString().slice(0, 10),
  );
  const [locationId, setLocationId] = useState(
    existing?.purchase.location_id ?? "",
  );
  const [notes, setNotes] = useState(existing?.purchase.notes ?? "");
  const [discount, setDiscount] = useState(
    existing && existing.purchase.discount
      ? String(existing.purchase.discount)
      : "",
  );
  const [tax, setTax] = useState(
    existing && existing.purchase.tax ? String(existing.purchase.tax) : "",
  );
  const [other, setOther] = useState(
    existing && existing.purchase.other_charges
      ? String(existing.purchase.other_charges)
      : "",
  );
  const [lines, setLines] = useState<Line[]>(() =>
    existing
      ? existing.items.map((i) => ({
          key: i.id,
          product_id: i.product_id,
          variant_id: i.variant_id ?? "",
          quantity: String(i.qty_expected),
          unit_cost: String(i.unit_cost),
          discount: i.discount ? String(i.discount) : "",
        }))
      : [newLine()],
  );
  const [error, setError] = useState("");
  // Shown right under the line it concerns (the form-level error can be far off-screen).
  const [lineNote, setLineNote] = useState<{ key: string; msg: string } | null>(
    null,
  );
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  // One id per form: a retry after a dropped connection edits, never duplicates.
  const [purchaseId] = useState(
    () => existing?.purchase.id ?? crypto.randomUUID(),
  );

  // What this supplier last charged per item: pre-fills an EMPTY cost, never overwrites typing.
  const { data: lastCosts = {} } = useSupplierLastCosts(
    shopId,
    supplierId || null,
  );
  const effectiveLocation = locationId || rooms[0]?.id || "";
  const activeSuppliers = suppliers.filter(
    (s) => s.is_active || s.id === existing?.purchase.supplier_id,
  );
  // Every product (archived ones are filtered out of the search, but an old purchase that
  // already uses one must still show its name).
  const pickerOptions = useMemo(
    () => buildPickerOptions(products, variants),
    [products, variants],
  );
  // Stock on hand per product / size, all rooms together.
  const stockByKey = useMemo(() => {
    const m = new Map<string, number>();
    for (const lv of levels) {
      const k = optionKey(lv.product_id, lv.variant_id);
      m.set(k, (m.get(k) ?? 0) + Number(lv.quantity ?? 0));
    }
    return m;
  }, [levels]);
  const hintOf = (o: PickerOption) => {
    const q = stockByKey.get(o.key) ?? 0;
    return `${q} in stock`;
  };

  function pickProduct(lineKey: string, o: PickerOption) {
    const dup = findDuplicateLine(lines, o.productId, o.variantId, lineKey);
    if (dup) {
      setLineNote({
        key: lineKey,
        msg: `That item is already on line ${dup}. Change its quantity there instead of adding it twice.`,
      });
      return;
    }
    setLineNote(null);
    setError("");
    const last = lastCosts[o.key];
    setLines((ls) =>
      ls.map((l) =>
        l.key !== lineKey
          ? l
          : {
              ...l,
              product_id: o.productId,
              variant_id: o.variantId,
              // Only an EMPTY cost is filled; anything the user typed is left alone.
              unit_cost:
                l.unit_cost.trim() === "" && last !== undefined
                  ? String(last)
                  : l.unit_cost,
            },
      ),
    );
  }

  /** Lines confirmed in the bulk preview: an item already on the form gets MORE quantity, never a second line. */
  function addBulkLines(added: BulkLine[]) {
    setError("");
    setLineNote(null);
    setLines((ls) => {
      const next = ls.filter(
        (l) =>
          l.product_id || l.unit_cost.trim() !== "" || l.discount.trim() !== "",
      ); // drop an untouched starter line
      for (const a of added) {
        const at = next.findIndex(
          (l) =>
            l.product_id === a.option.productId &&
            l.variant_id === a.option.variantId,
        );
        if (at >= 0) {
          const cur = next[at];
          next[at] = {
            ...cur,
            quantity: String(n(cur.quantity) + a.quantity),
            unit_cost: cur.unit_cost.trim() === "" ? a.cost : cur.unit_cost,
          };
        } else {
          next.push({
            ...newLine(),
            product_id: a.option.productId,
            variant_id: a.option.variantId,
            quantity: String(a.quantity),
            unit_cost: a.cost,
          });
        }
      }
      return next.length > 0 ? next : [newLine()];
    });
    toast.success(
      `${added.length} line${added.length !== 1 ? "s" : ""} added. Check them, then save.`,
    );
  }

  const sub = lines.reduce(
    (a, l) => a + Math.max(0, n(l.quantity) * n(l.unit_cost) - n(l.discount)),
    0,
  );
  const grand = Math.max(0, sub - n(discount)) + n(tax) + n(other);

  const setLine = (key: string, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  async function submit(status: "draft" | "ordered") {
    setError("");
    if (!supplierId) return setError("Choose a supplier.");
    if (!effectiveLocation)
      return setError("Choose where the stock will be delivered.");
    const dup = findAnyDuplicate(lines);
    if (dup)
      return setError(
        `Lines ${dup.first} and ${dup.second} are the same item. Combine them into one line.`,
      );
    const items: PurchaseItemInput[] = [];
    for (const [i, l] of lines.entries()) {
      if (!l.product_id) return setError(`Line ${i + 1}: choose a product.`);
      const hasSizes = variants.some((v) => v.product_id === l.product_id);
      if (hasSizes && !l.variant_id)
        return setError(`Line ${i + 1}: choose a size.`);
      const q = n(l.quantity);
      if (!Number.isInteger(q) || q < 1)
        return setError(
          `Line ${i + 1}: quantity must be a whole number of 1 or more.`,
        );
      if (l.unit_cost.trim() === "" || n(l.unit_cost) < 0)
        return setError(`Line ${i + 1}: enter the unit cost.`);
      if (n(l.discount) < 0 || n(l.discount) > q * n(l.unit_cost))
        return setError(`Line ${i + 1}: discount is more than the item total.`);
      items.push({
        product_id: l.product_id,
        variant_id: l.variant_id || null,
        quantity: q,
        unit_cost: n(l.unit_cost),
        discount: n(l.discount),
      });
    }
    if (n(discount) > sub)
      return setError("The discount is more than the subtotal.");
    try {
      const id = await save.mutateAsync({
        purchase: {
          id: purchaseId,
          supplier_id: supplierId,
          reference,
          purchase_date: date,
          location_id: effectiveLocation,
          notes,
          discount: n(discount),
          tax: n(tax),
          other_charges: n(other),
          status,
        },
        items,
      });
      toast.success(
        status === "ordered" ? "Purchase saved as ordered." : "Draft saved.",
      );
      router.replace(`/purchases/${id}`);
    } catch (err) {
      setError(purchasingError(err, "Could not save the purchase. Try again."));
    }
  }

  if (!editable) {
    return (
      <div className="card p-8 text-center text-sm">
        This purchase can no longer be edited.{" "}
        <Link className="underline" href={`/purchases/${purchaseId}`}>
          View it
        </Link>
      </div>
    );
  }

  return (
    <div className="w-full space-y-4">
      <Link href="/purchases" className="btn btn-ghost btn-sm inline-flex">
        ← Purchases
      </Link>
      <h1 className="text-2xl font-display">
        {existing ? "Edit purchase" : "New purchase"}
      </h1>
      <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
        Saving a purchase does not add stock. You add stock when the goods
        arrive, by marking it received.
      </p>

      <div className="card p-4 sm:p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium mb-1.5">Supplier *</label>
          <div className="flex gap-2">
            <select
              className="input flex-1"
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
            >
              <option value="">Choose supplier…</option>
              {activeSuppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSupplierOpen(true)}
            >
              New
            </button>
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Invoice / reference number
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
            Purchase date
          </label>
          <input
            className="input"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Deliver to *
          </label>
          <select
            className="input"
            value={effectiveLocation}
            onChange={(e) => setLocationId(e.target.value)}
          >
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
        <div className="sm:col-span-2">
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
      </div>

      <div className="card p-4 sm:p-6 space-y-4">
        <h2 className="font-semibold">Items</h2>
        {lines.map((l, i) => {
          const lineTotal = Math.max(
            0,
            n(l.quantity) * n(l.unit_cost) - n(l.discount),
          );
          return (
            <div
              key={l.key}
              className="rounded-xl p-3 space-y-2"
              style={{ border: "1px solid var(--color-border-input)" }}
            >
              <div className="flex gap-2">
                <ProductPicker
                  options={pickerOptions}
                  selectedKey={
                    l.product_id ? optionKey(l.product_id, l.variant_id) : ""
                  }
                  onSelect={(o) => pickProduct(l.key, o)}
                  hintOf={hintOf}
                  ariaLabel={`Product for line ${i + 1}`}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  style={{ color: "var(--color-danger)" }}
                  disabled={lines.length === 1}
                  onClick={() =>
                    setLines((ls) => ls.filter((x) => x.key !== l.key))
                  }
                  aria-label={`Remove line ${i + 1}`}
                >
                  ✕
                </button>
              </div>
              {lineNote?.key === l.key && (
                <p
                  className="text-sm"
                  role="alert"
                  style={{ color: "var(--color-danger)" }}
                >
                  {lineNote.msg}
                </p>
              )}
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-xs mb-1">Quantity</label>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    step={1}
                    value={l.quantity}
                    onChange={(e) =>
                      setLine(l.key, { quantity: e.target.value })
                    }
                  />
                </div>
                <div>
                  <label className="block text-xs mb-1">Unit cost (KES)</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step="any"
                    value={l.unit_cost}
                    onChange={(e) =>
                      setLine(l.key, { unit_cost: e.target.value })
                    }
                  />
                  {(() => {
                    const last = l.product_id
                      ? lastCosts[optionKey(l.product_id, l.variant_id)]
                      : undefined;
                    if (last === undefined) return null;
                    const same =
                      Math.abs(n(l.unit_cost) - last) < 0.005 &&
                      l.unit_cost.trim() !== "";
                    return same ? (
                      <p
                        className="text-xs mt-1"
                        style={{ color: "var(--color-ink-tertiary)" }}
                      >
                        Same as last paid to this supplier
                      </p>
                    ) : (
                      <button
                        type="button"
                        className="text-xs mt-1 underline"
                        style={{ color: "var(--color-ink-secondary)" }}
                        onClick={() =>
                          setLine(l.key, { unit_cost: String(last) })
                        }
                      >
                        Last paid {formatCurrency(last)}: use it
                      </button>
                    );
                  })()}
                </div>
                <div>
                  <label className="block text-xs mb-1">Discount (KES)</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step="any"
                    value={l.discount}
                    onChange={(e) =>
                      setLine(l.key, { discount: e.target.value })
                    }
                  />
                </div>
              </div>
              <p
                className="text-xs text-right"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Item subtotal: {formatCurrency(lineTotal)}
              </p>
            </div>
          );
        })}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => setLines((ls) => [...ls, newLine()])}
        >
          + Add another product
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm ml-2"
          onClick={() => setBulkOpen(true)}
        >
          Add many (paste or upload)
        </button>
      </div>

      <div className="card p-4 sm:p-6 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-sm font-medium mb-1.5">
              Discount (KES)
            </label>
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              value={discount}
              onChange={(e) => setDiscount(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1.5">
              Tax (KES, optional)
            </label>
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              value={tax}
              onChange={(e) => setTax(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1.5">
              Transport / other (KES)
            </label>
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              value={other}
              onChange={(e) => setOther(e.target.value)}
            />
          </div>
        </div>
        <dl
          className="text-sm space-y-1 pt-2 border-t"
          style={{ borderColor: "var(--color-surface-2)" }}
        >
          <div className="flex justify-between">
            <dt>Subtotal</dt>
            <dd>{formatCurrency(sub)}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Discount</dt>
            <dd>− {formatCurrency(n(discount))}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Tax</dt>
            <dd>{formatCurrency(n(tax))}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Transport / other</dt>
            <dd>{formatCurrency(n(other))}</dd>
          </div>
          <div className="flex justify-between font-semibold text-base">
            <dt>Grand total</dt>
            <dd>{formatCurrency(grand)}</dd>
          </div>
        </dl>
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
      <div className="flex flex-wrap justify-end gap-2">
        <button
          className="btn btn-secondary"
          disabled={save.isPending}
          onClick={() => submit("draft")}
        >
          Save as draft
        </button>
        <button
          className="btn btn-primary"
          disabled={save.isPending}
          onClick={() => submit("ordered")}
        >
          {save.isPending ? "Saving…" : "Save as ordered"}
        </button>
      </div>

      <BulkLinesModal
        isOpen={bulkOpen}
        onClose={() => setBulkOpen(false)}
        options={pickerOptions}
        lastCosts={lastCosts}
        existingLineCount={lines.filter((l) => l.product_id).length}
        onAdd={addBulkLines}
      />
      <SupplierFormModal
        shopId={shopId}
        supplier={null}
        isOpen={supplierOpen}
        onClose={() => setSupplierOpen(false)}
        onSaved={(id) => setSupplierId(id)}
      />
    </div>
  );
}
