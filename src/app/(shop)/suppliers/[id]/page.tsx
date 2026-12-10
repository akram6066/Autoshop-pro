"use client";

import { useState, use } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import {
  useSuppliers,
  useSupplierSummaries,
  usePurchases,
  useSupplierPayments,
  useSupplierOpeningBalances,
  useSupplierProducts,
  useVoidOpeningBalance,
  useDeleteSupplier,
  purchasingError,
} from "@/hooks/usePurchasing";
import { SupplierFormModal } from "@/components/purchasing/SupplierFormModal";
import { PaymentModal } from "@/components/purchasing/PaymentModal";
import { OpeningBalanceModal } from "@/components/purchasing/OpeningBalanceModal";
import { StatusBadge } from "@/components/purchasing/StatusBadge";
import { orderStats } from "@/lib/purchasing/supplierStats";
import { formatCurrency, formatDate } from "@/lib/utils";

export default function SupplierDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const router = useRouter();
  const shopId = useAuthStore(selectShopId);
  const { data: suppliers = [], isLoading } = useSuppliers(shopId);
  const { data: summaries = {} } = useSupplierSummaries(shopId);
  const { data: purchases = [] } = usePurchases(shopId);
  const { data: payments = [] } = useSupplierPayments(shopId, id);
  const { data: opening = [] } = useSupplierOpeningBalances(shopId, id);
  const {
    data: boughtRows = [],
    isLoading: boughtLoading,
    isError: boughtError,
  } = useSupplierProducts(shopId, id);
  const voidOpening = useVoidOpeningBalance(shopId);
  const del = useDeleteSupplier(shopId);
  const [openingOpen, setOpeningOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);

  const supplier = suppliers.find((s) => s.id === id);
  const sum = summaries[id];
  const history = purchases.filter((p) => p.supplier_id === id);

  if (isLoading)
    return <div className="card p-8 text-center text-sm">Loading…</div>;
  if (!supplier) {
    return (
      <div className="card p-8 text-center">
        <p className="mb-2">Supplier not found.</p>
        <Link href="/suppliers" className="btn btn-secondary btn-sm">
          Back to suppliers
        </Link>
      </div>
    );
  }

  async function remove() {
    if (!confirm(`Delete ${supplier!.name}? This cannot be undone.`)) return;
    try {
      await del.mutateAsync(id);
      toast.success("Supplier deleted.");
      router.replace("/suppliers");
    } catch (err) {
      toast.error(purchasingError(err, "Could not delete the supplier."));
    }
  }

  const owed = Math.max(0, sum?.outstanding ?? 0);
  const hasHistory =
    history.length > 0 || payments.length > 0 || opening.length > 0;
  const onOrderTotal = history
    .filter((p) => p.status === "ordered")
    .reduce((a, p) => a + Number(p.grand_total ?? 0), 0);
  const stats = orderStats(history);
  const oldDebt = opening.reduce((a, e) => a + (e.voided_at ? 0 : e.amount), 0);

  async function voidEntry(entryId: string) {
    if (
      !confirm(
        "Remove this old debt entry? It will be kept in the history as removed.",
      )
    )
      return;
    try {
      await voidOpening.mutateAsync({ entryId });
      toast.success("Old debt entry removed.");
    } catch (err) {
      toast.error(purchasingError(err, "Could not remove the entry."));
    }
  }

  return (
    <div className="w-full space-y-4">
      <Link href="/suppliers" className="btn btn-ghost btn-sm inline-flex">
        ← Suppliers
      </Link>

      <div className="card p-4 sm:p-6 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-display">{supplier.name}</h1>
            <p
              className="text-sm"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              {supplier.is_active ? "Active" : "Inactive"}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setEditOpen(true)}
            >
              Edit
            </button>
            {!hasHistory && (
              <button
                className="btn btn-ghost btn-sm"
                style={{ color: "var(--color-danger)" }}
                onClick={remove}
              >
                Delete
              </button>
            )}
          </div>
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
          {(
            [
              ["Contact person", supplier.contact_person],
              ["Phone", supplier.phone],
              ["Email", supplier.email],
              ["Address", supplier.address],
              ["Tax PIN", supplier.tax_pin],
              ["Notes", supplier.notes],
            ] as const
          ).map(([k, v]) =>
            v ? (
              <div key={k} className="flex gap-2">
                <dt style={{ color: "var(--color-ink-tertiary)" }}>{k}:</dt>
                <dd>{v}</dd>
              </div>
            ) : null,
          )}
        </dl>
        {hasHistory && (
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            This supplier has history, so it cannot be deleted. Edit it and
            untick “Active” to stop using it.
          </p>
        )}
      </div>

      <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
        {stats.orders === 0 ? (
          "No orders yet."
        ) : (
          <>
            <strong>{stats.orders}</strong> order{stats.orders !== 1 ? "s" : ""}{" "}
            ({stats.received} received
            {stats.waiting > 0 ? `, ${stats.waiting} waiting for delivery` : ""}
            ){stats.firstOrder && <> · first {formatDate(stats.firstOrder)}</>}
            {stats.lastOrder && <> · last {formatDate(stats.lastOrder)}</>}
          </>
        )}
        {stats.cancelled > 0 && (
          <span style={{ color: "var(--color-ink-tertiary)" }}>
            {" "}
            · {stats.cancelled} cancelled
          </span>
        )}
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {(
          [
            ["Total purchases", sum?.total_purchases ?? 0],
            ["Old debt (before the app)", oldDebt],
            ["Total payments", sum?.total_payments ?? 0],
            ["Outstanding balance", owed],
          ] as const
        ).map(([label, v]) => (
          <div key={label} className="card p-4">
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              {label}
            </p>
            <p
              className="text-xl font-semibold"
              style={{
                color:
                  label === "Outstanding balance" && v > 0
                    ? "var(--color-danger)"
                    : undefined,
              }}
            >
              {formatCurrency(v)}
            </p>
          </div>
        ))}
      </div>
      <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
        Purchases count once stock has been received. Outstanding = purchases +
        old debt − payments.
      </p>

      <div className="flex gap-2">
        <Link
          href={`/purchases/new?supplier=${id}`}
          className="btn btn-primary btn-sm"
        >
          New purchase
        </Link>
        <button
          className="btn btn-primary btn-sm"
          disabled={owed <= 0}
          onClick={() => setPayOpen(true)}
        >
          {owed > 0
            ? `Pay supplier (${formatCurrency(owed)} owed)`
            : "Pay supplier"}
        </button>
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => setOpeningOpen(true)}
        >
          Add old debt
        </button>
      </div>

      {owed <= 0 && (
        <p
          className="text-sm card px-4 py-3"
          style={{ color: "var(--color-ink-secondary)" }}
        >
          {onOrderTotal > 0
            ? `Nothing is owed yet. ${formatCurrency(onOrderTotal)} is on order and becomes owed when you receive the goods. To pay before delivery, open the purchase and use “Pay in advance”.`
            : "Nothing is owed to this supplier right now."}
        </p>
      )}

      <section>
        <h2 className="font-semibold mb-1">
          Products bought from {supplier.name}
        </h2>
        <p
          className="text-xs mb-2"
          style={{ color: "var(--color-ink-tertiary)" }}
        >
          Counts only what has arrived. Money is what those units cost after
          discounts.
        </p>
        {boughtLoading ? (
          <div className="card p-6 text-sm text-center">Loading…</div>
        ) : boughtError ? (
          <div
            className="card p-6 text-sm text-center"
            role="alert"
            style={{ color: "var(--color-danger)" }}
          >
            Could not load the products. Try again.
          </div>
        ) : boughtRows.length === 0 ? (
          <div
            className="card p-6 text-sm text-center"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Nothing bought from this supplier yet.
          </div>
        ) : (
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr
                  style={{ background: "var(--color-surface-1)" }}
                  className="text-xs"
                >
                  <th className="text-left p-3">Product</th>
                  <th className="text-right p-3">Bought</th>
                  <th className="text-right p-3">Spent</th>
                  <th className="text-right p-3">Last price</th>
                  <th className="text-left p-3">Last bought</th>
                  <th className="text-right p-3">On order</th>
                </tr>
              </thead>
              <tbody>
                {boughtRows.map((r) => (
                  <tr
                    key={`${r.product_id}|${r.variant_id}`}
                    style={{ borderTop: "1px solid var(--color-surface-2)" }}
                  >
                    <td className="p-3">
                      {r.product_id ? (
                        <Link
                          href={`/inventory/${r.product_id}`}
                          className="font-medium underline-offset-2 hover:underline"
                        >
                          {r.product_name}
                        </Link>
                      ) : (
                        <span className="font-medium">{r.product_name}</span>
                      )}
                      <div
                        className="text-xs"
                        style={{ color: "var(--color-ink-tertiary)" }}
                      >
                        {[r.size, r.sku].filter(Boolean).join(" · ")}
                        {r.orders > 0 &&
                          ` · in ${r.orders} order${r.orders !== 1 ? "s" : ""}`}
                      </div>
                    </td>
                    <td className="p-3 text-right">{r.qty_received}</td>
                    <td className="p-3 text-right">
                      {formatCurrency(r.spent)}
                      {r.cost_unknown_qty > 0 && (
                        <div
                          className="text-xs"
                          style={{ color: "var(--color-warning)" }}
                        >
                          {r.cost_unknown_qty} without cost
                        </div>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      {r.last_unit_cost === null
                        ? "—"
                        : formatCurrency(r.last_unit_cost)}
                    </td>
                    <td className="p-3">
                      {r.last_bought ? formatDate(r.last_bought) : "—"}
                    </td>
                    <td className="p-3 text-right">
                      {r.on_order > 0 ? r.on_order : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h2 className="font-semibold mb-2">Purchase history</h2>
        {history.length === 0 ? (
          <div
            className="card p-6 text-sm text-center"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            No purchases yet.
          </div>
        ) : (
          <div className="space-y-2">
            {history.map((p) => (
              <Link
                key={p.id}
                href={`/purchases/${p.id}`}
                className="card px-4 py-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-medium truncate">
                    {p.reference || `Purchase ${p.id.slice(0, 8)}`}
                  </p>
                  <p
                    className="text-xs"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {p.purchase_date
                      ? formatDate(p.purchase_date)
                      : formatDate(p.created_at)}
                  </p>
                </div>
                <StatusBadge status={p.status} />
                <p className="font-medium">{formatCurrency(p.grand_total)}</p>
              </Link>
            ))}
          </div>
        )}
      </section>

      {opening.length > 0 && (
        <section>
          <h2 className="font-semibold mb-2">Old debt (before the app)</h2>
          <div className="space-y-2">
            {opening.map((e) => (
              <div
                key={e.id}
                className="card px-4 py-3 flex items-center justify-between gap-3 text-sm"
                style={e.voided_at ? { opacity: 0.6 } : undefined}
              >
                <div className="min-w-0">
                  <p className="font-medium">
                    {formatDate(e.as_of)}
                    {e.voided_at && (
                      <span className="ml-2 text-xs">(removed)</span>
                    )}
                  </p>
                  {e.note && (
                    <p
                      className="text-xs truncate"
                      style={{ color: "var(--color-ink-tertiary)" }}
                    >
                      {e.note}
                    </p>
                  )}
                </div>
                <p
                  className="font-medium"
                  style={
                    e.voided_at ? { textDecoration: "line-through" } : undefined
                  }
                >
                  {formatCurrency(e.amount)}
                </p>
                {!e.voided_at && (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ color: "var(--color-danger)" }}
                    disabled={voidOpening.isPending}
                    onClick={() => voidEntry(e.id)}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      <section>
        <h2 className="font-semibold mb-2">Payment history</h2>
        {payments.length === 0 ? (
          <div
            className="card p-6 text-sm text-center"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            No payments yet.
          </div>
        ) : (
          <div className="space-y-2">
            {payments.map((p) => (
              <div
                key={p.id}
                className="card px-4 py-3 flex items-center justify-between gap-3 text-sm"
              >
                <div className="min-w-0">
                  <p className="font-medium">
                    {formatDate(p.paid_on)} · {p.method.toUpperCase()}
                  </p>
                  <p
                    className="text-xs truncate"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {[
                      p.reference,
                      p.purchase_id ? "On a purchase" : "On account",
                      p.notes,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <p className="font-medium">{formatCurrency(p.amount)}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      <SupplierFormModal
        shopId={shopId}
        supplier={supplier}
        isOpen={editOpen}
        onClose={() => setEditOpen(false)}
      />
      <OpeningBalanceModal
        shopId={shopId}
        supplierId={id}
        isOpen={openingOpen}
        onClose={() => setOpeningOpen(false)}
      />
      <PaymentModal
        shopId={shopId}
        supplierId={id}
        owed={owed}
        heading={`Paying ${supplier.name}`}
        isOpen={payOpen}
        onClose={() => setPayOpen(false)}
      />
    </div>
  );
}
