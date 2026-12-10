"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { useRestockWorkspace } from "@/stores/restockStore";
import { useRooms } from "@/hooks/useRooms";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { purchasingError, useSuppliers } from "@/hooks/usePurchasing";
import {
  useRestockContext,
  useSaveRestockWorkspace,
  useSetStockTarget,
} from "@/hooks/useRestock";
import { RestockLineCard } from "@/components/purchasing/RestockLineCard";
import {
  INVOICE_STATUSES,
  INVOICE_STATUS_LABELS,
  isInvoiceStatus,
} from "@/lib/purchasing/invoiceStatus";
import {
  UNASSIGNED,
  buildWorkspacePayload,
  formatCents,
  groupLines,
  groupTotals,
  reviewWarnings,
} from "@/lib/purchasing/restock";

type Step = "edit" | "review";

export default function RestockWorkspacePage() {
  const router = useRouter();
  const shopId = useAuthStore(selectShopId);
  const { isOnline } = useOnlineStatus();
  const { data: suppliers = [] } = useSuppliers(shopId);
  const { data: rooms = [] } = useRooms(shopId);

  // Only this user's workspace for this shop; empty until the signed-in user is known.
  const store = useRestockWorkspace();
  const lines = store.lines;
  const [step, setStep] = useState<Step>("edit");
  const [error, setError] = useState("");
  const [supName, setSupName] = useState("");
  const [supPhone, setSupPhone] = useState("");
  const save = useSaveRestockWorkspace(shopId);
  const setTarget = useSetStockTarget(shopId);

  const requests = useMemo(
    () =>
      lines.map((l) => ({
        productId: l.productId,
        variantId: l.variantId,
        locationId: l.locationId,
      })),
    [lines],
  );
  const { data: ctx = {} } = useRestockContext(shopId, requests, isOnline);

  // Prefill the preferred supplier once per line; the owner can always change it.
  const prefilled = useRef(new Set<string>());
  useEffect(() => {
    for (const l of lines) {
      const c = ctx[l.key];
      if (!c || prefilled.current.has(l.key)) continue;
      prefilled.current.add(l.key);
      if (l.supplierKey === UNASSIGNED && c.preferred_supplier_id) {
        store.updateLine(l.key, { supplierKey: c.preferred_supplier_id });
      }
      // The database computes max(0, target - stock at THIS location/size - outstanding).
      // It fills only a quantity the user has not typed.
      if (c.suggested_qty !== null && c.suggested_qty > 0)
        store.applySuggestion(l.key, c.suggested_qty);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, lines]);

  const groups = useMemo(() => groupLines(lines), [lines]);
  const warnings = useMemo(
    () => reviewWarnings(groups, store.invoices),
    [groups, store.invoices],
  );
  const blocking = warnings.filter((w) => w.blocking);
  const supplierName = (key: string): string =>
    key === UNASSIGNED
      ? "No supplier yet"
      : key.startsWith("new:")
        ? (store.newSuppliers.find((s) => `new:${s.id}` === key)?.name ??
          "New supplier")
        : (suppliers.find((s) => s.id === key)?.name ?? "Supplier");
  const roomName = (id: string) =>
    rooms.find((r) => r.id === id)?.name ?? "Location";

  const overall = groups.reduce(
    (a, g) => {
      const t = groupTotals(g);
      return {
        cents: a.cents + t.knownCents,
        estimate: a.estimate || t.isEstimate,
      };
    },
    { cents: 0, estimate: false },
  );

  function addSupplier() {
    const name = supName.trim();
    if (!name) return;
    if (
      suppliers.some((s) => s.name.trim().toLowerCase() === name.toLowerCase())
    ) {
      toast.error(
        "A supplier with this name already exists. Pick it from the list.",
      );
      return;
    }
    store.addNewSupplier(name, supPhone);
    setSupName("");
    setSupPhone("");
  }

  async function submit(mode: "draft" | "ordered") {
    setError("");
    if (!isOnline) {
      setError(
        "You are offline. Purchases need a connection. Your list is saved on this device.",
      );
      return;
    }
    if (blocking.length > 0) {
      setStep("edit");
      setError(blocking[0].message);
      return;
    }
    const groupIds = store.ensureGroupIds();
    const payload = buildWorkspacePayload({
      lines,
      newSuppliers: store.newSuppliers,
      invoices: store.invoices,
      groupIds,
      batchId: store.batchId,
      today: new Date().toISOString().slice(0, 10),
      mode,
    });
    try {
      const saved = await save.mutateAsync(payload);
      const draftsLeft = saved.filter((s) => s.status === "draft").length;
      toast.success(
        mode === "draft"
          ? `Saved ${saved.length} draft purchase(s). No stock was added.`
          : `Confirmed ${saved.length - draftsLeft} purchase(s)${draftsLeft > 0 ? `; ${draftsLeft} without a supplier stayed as draft` : ""}. Stock is added when you receive the goods.`,
      );
      store.clear();
      router.push("/purchases");
    } catch (err) {
      setError(
        purchasingError(
          err,
          "Could not save the purchases. Nothing was changed. Please try again.",
        ),
      );
    }
  }

  function cancelAll() {
    if (lines.length > 0 && !window.confirm("Discard this restock list?"))
      return;
    store.clear();
    router.push("/inventory");
  }

  if (!store.ready) {
    return (
      <div className="card p-8 text-center text-sm">
        Loading your restock list…
      </div>
    );
  }

  if (lines.length === 0) {
    return (
      <div className="card p-8 text-center space-y-3">
        <h1 className="font-display text-2xl">Restock</h1>
        <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
          Nothing to restock yet. Add products from Inventory or Low Stock with
          the Restock button.
        </p>
        <div className="flex justify-center gap-2">
          <Link href="/stock-alerts" className="btn btn-primary btn-sm">
            Low stock
          </Link>
          <Link href="/inventory" className="btn btn-secondary btn-sm">
            Inventory
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-4xl">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-display text-2xl">Restock</h1>
          <p
            className="text-sm"
            style={{ color: "var(--color-ink-secondary)" }}
          >
            Plan what to buy. Stock only increases when the goods are received.
          </p>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={cancelAll}>
          Cancel
        </button>
      </div>

      {!isOnline && (
        <p
          className="card p-3 text-sm"
          role="status"
          style={{ color: "var(--color-warning)" }}
        >
          You are offline. Your list is saved on this device. Saving purchases
          needs a connection.
        </p>
      )}

      {step === "edit" && (
        <>
          <div className="card p-4 space-y-2">
            <h2 className="font-semibold text-sm">Add a new supplier</h2>
            <div className="flex flex-wrap gap-2">
              <input
                className="input"
                placeholder="Supplier name"
                value={supName}
                onChange={(e) => setSupName(e.target.value)}
              />
              <input
                className="input"
                placeholder="Phone (optional)"
                value={supPhone}
                onChange={(e) => setSupPhone(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={addSupplier}
              >
                Add
              </button>
            </div>
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              The supplier is created when you save. Then pick it on any line
              below.
            </p>
          </div>

          {lines.map((l) => (
            <RestockLineCard
              key={l.key}
              line={l}
              context={ctx[l.key]}
              suppliers={suppliers.filter((s) => s.is_active)}
              newSuppliers={store.newSuppliers}
              rooms={rooms}
              onChange={(patch) => store.updateLine(l.key, patch)}
              onQuantity={(q) => store.setQuantity(l.key, q)}
              onRemove={() => store.removeLine(l.key)}
              onTarget={(target) =>
                setTarget.mutate(
                  {
                    roomId: l.locationId,
                    productId: l.productId,
                    variantId: l.variantId,
                    target,
                  },
                  {
                    onError: (e) =>
                      toast.error(
                        purchasingError(e, "Could not save the target stock."),
                      ),
                  },
                )
              }
            />
          ))}

          <div className="card p-4 space-y-3">
            <h2 className="font-semibold text-sm">Invoices by supplier</h2>
            {groups
              .filter(
                (g, i, a) =>
                  a.findIndex((x) => x.supplierKey === g.supplierKey) === i,
              )
              .map((g) => {
                const inv = store.invoices[g.supplierKey];
                const disabled = g.supplierKey === UNASSIGNED;
                return (
                  <div
                    key={g.supplierKey}
                    className="grid gap-2 sm:grid-cols-5 items-end"
                  >
                    <p className="text-sm font-medium sm:col-span-5">
                      {supplierName(g.supplierKey)}
                    </p>
                    <select
                      className="input"
                      disabled={disabled}
                      value={inv?.status ?? "NOT_ISSUED"}
                      onChange={(e) => {
                        if (isInvoiceStatus(e.target.value))
                          store.setInvoice(g.supplierKey, {
                            status: e.target.value,
                          });
                      }}
                      aria-label={`Invoice status for ${supplierName(g.supplierKey)}`}
                    >
                      {INVOICE_STATUSES.map((st) => (
                        <option key={st} value={st}>
                          {INVOICE_STATUS_LABELS[st]}
                        </option>
                      ))}
                    </select>
                    <input
                      className="input"
                      placeholder="Invoice reference (optional)"
                      disabled={disabled}
                      value={inv?.reference ?? ""}
                      onChange={(e) => {
                        const reference = e.target.value;
                        const cur = inv?.status ?? "NOT_ISSUED";
                        // A reference means the invoice exists; never leave it "not issued".
                        store.setInvoice(
                          g.supplierKey,
                          reference.trim() !== "" && cur === "NOT_ISSUED"
                            ? { reference, status: "RECEIVED" }
                            : { reference },
                        );
                      }}
                      aria-label={`Invoice reference for ${supplierName(g.supplierKey)}`}
                    />
                    <input
                      className="input"
                      type="date"
                      disabled={disabled}
                      value={inv?.date ?? ""}
                      onChange={(e) =>
                        store.setInvoice(g.supplierKey, {
                          date: e.target.value,
                        })
                      }
                      aria-label={`Invoice date for ${supplierName(g.supplierKey)}`}
                    />
                    <input
                      className="input"
                      placeholder="Notes (optional)"
                      value={inv?.notes ?? ""}
                      onChange={(e) =>
                        store.setInvoice(g.supplierKey, {
                          notes: e.target.value,
                        })
                      }
                    />
                    {!disabled && (
                      <label className="flex items-center gap-2 text-xs sm:col-span-5">
                        <input
                          type="checkbox"
                          checked={lines
                            .filter((l) => l.supplierKey === g.supplierKey)
                            .every((l) => l.makePreferred)}
                          onChange={(e) =>
                            store.setGroupPreferred(
                              g.supplierKey,
                              e.target.checked,
                            )
                          }
                        />
                        Use as preferred supplier for these products (future
                        purchases only; past purchases never change)
                      </label>
                    )}
                  </div>
                );
              })}
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              An invoice attachment cannot be uploaded yet (file storage is not
              set up). Add the reference now or later.
            </p>
          </div>

          {error && (
            <p
              role="alert"
              className="text-sm"
              style={{ color: "var(--color-danger)" }}
            >
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              className="btn btn-primary"
              onClick={() => {
                setError("");
                setStep("review");
              }}
            >
              Review
            </button>
          </div>
        </>
      )}

      {step === "review" && (
        <div className="space-y-3" data-testid="restock-review">
          <div className="card p-4 space-y-3">
            <h2 className="font-semibold">Review</h2>
            {groups.map((g) => {
              const t = groupTotals(g);
              return (
                <div
                  key={g.key}
                  className="border-t pt-3"
                  style={{ borderColor: "var(--color-surface-2)" }}
                >
                  <p className="font-medium text-sm">
                    {supplierName(g.supplierKey)} · deliver to{" "}
                    {roomName(g.locationId)}
                    {store.invoices[g.supplierKey]?.reference
                      ? ` · invoice ${store.invoices[g.supplierKey]?.reference}`
                      : ""}
                  </p>
                  <ul className="text-sm mt-1 space-y-1">
                    {g.lines.map((l) => (
                      <li
                        key={l.key}
                        className="flex flex-wrap justify-between gap-2"
                      >
                        <span>
                          {l.name}
                          {l.size ? ` — ${l.size}` : ""} × {l.quantity}
                          <span
                            className="text-xs"
                            style={{ color: "var(--color-ink-tertiary)" }}
                          >
                            {" "}
                            (stock now {l.currentQty})
                          </span>
                        </span>
                        <span>
                          {l.costMode === "unknown" || l.costMode === "unset"
                            ? "cost not known"
                            : `${l.unitCost}${l.costMode === "previous" ? " (previous cost)" : ""}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-sm font-medium mt-1">
                    {t.isEstimate
                      ? "Estimated total (excludes lines without cost): "
                      : "Total: "}
                    {formatCents(t.knownCents)}
                  </p>
                </div>
              );
            })}
            <p className="font-semibold">
              {overall.estimate
                ? "Estimated purchase total: "
                : "Purchase total: "}
              {formatCents(overall.cents)}
              {overall.estimate && (
                <span className="text-xs font-normal">
                  {" "}
                  (incomplete: some costs are missing)
                </span>
              )}
            </p>
          </div>

          {warnings.length > 0 && (
            <ul className="card p-4 text-sm space-y-1" aria-label="Warnings">
              {warnings.map((w, i) => (
                <li
                  key={i}
                  style={{
                    color: w.blocking
                      ? "var(--color-danger)"
                      : "var(--color-warning)",
                  }}
                >
                  {w.blocking ? "Fix: " : "Note: "}
                  {w.message}
                </li>
              ))}
            </ul>
          )}
          {error && (
            <p
              role="alert"
              className="text-sm"
              style={{ color: "var(--color-danger)" }}
            >
              {error}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              className="btn btn-secondary"
              onClick={() => setStep("edit")}
            >
              Back and edit
            </button>
            <button
              className="btn btn-secondary"
              disabled={save.isPending || !isOnline}
              onClick={() => submit("draft")}
            >
              {save.isPending ? "Saving…" : "Save draft"}
            </button>
            <button
              className="btn btn-primary"
              disabled={save.isPending || !isOnline || blocking.length > 0}
              onClick={() => submit("ordered")}
            >
              {save.isPending ? "Saving…" : "Confirm purchase"}
            </button>
          </div>
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            Drafts and confirmed purchases do not add stock. Receive the goods
            from the purchase page when they arrive.
          </p>
        </div>
      )}
    </div>
  );
}
