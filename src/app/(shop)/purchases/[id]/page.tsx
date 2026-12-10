"use client";

import { useMemo, useState, use } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { useProducts } from "@/hooks/useProducts";
import { useShopVariants } from "@/hooks/useVariants";
import { useRooms } from "@/hooks/useRooms";
import {
  purchasingError,
  usePurchaseDetail,
  useReceivePurchase,
  useSetPurchaseStatus,
} from "@/hooks/usePurchasing";
import {
  useSetPurchaseInvoice,
  useSetPurchaseItemCost,
} from "@/hooks/useRestock";
import { parseCostText } from "@/lib/purchasing/restock";
import {
  INVOICE_STATUS_LABELS,
  invoiceStatusChoices,
  isInvoiceStatus,
  type InvoiceStatus,
} from "@/lib/purchasing/invoiceStatus";
import { PaymentModal } from "@/components/purchasing/PaymentModal";
import { StatusBadge } from "@/components/purchasing/StatusBadge";
import { formatCurrency, formatDate } from "@/lib/utils";

export default function PurchaseDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const shopId = useAuthStore(selectShopId);
  const { data, isLoading, isError } = usePurchaseDetail(shopId, id);
  const { data: products = [] } = useProducts(shopId);
  const { data: variants = [] } = useShopVariants(shopId);
  const { data: rooms = [] } = useRooms(shopId);
  const receive = useReceivePurchase(shopId);
  const setStatus = useSetPurchaseStatus(shopId);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [receiptId, setReceiptId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const [payOpen, setPayOpen] = useState(false);
  const setCost = useSetPurchaseItemCost(shopId);
  const setInvoice = useSetPurchaseInvoice(shopId);
  const [costText, setCostText] = useState<Record<string, string>>({});
  const [invRef, setInvRef] = useState<string | null>(null);
  const [invStatus, setInvStatus] = useState<InvoiceStatus | null>(null);
  const [invDate, setInvDate] = useState<string | null>(null);

  const names = useMemo(() => {
    const m: Record<string, string> = {};
    for (const p of products)
      m[p.id] = p.size ? `${p.name} — ${p.size}` : p.name;
    return m;
  }, [products]);

  if (isLoading)
    return (
      <div className="card p-8 text-center text-sm">Loading purchase…</div>
    );
  if (isError || !data) {
    return (
      <div className="card p-8 text-center">
        <p className="mb-2">Could not load this purchase.</p>
        <Link href="/purchases" className="btn btn-secondary btn-sm">
          Back to purchases
        </Link>
      </div>
    );
  }

  const { purchase: p, items, payments } = data;
  // Only a CONFIRMED purchase can be received; a draft adds no stock until it is marked as ordered.
  const canReceive = ["ordered", "partial"].includes(p.status);
  const canEdit = ["draft", "ordered"].includes(p.status);
  const paid = payments.reduce((a, x) => a + x.amount, 0);
  const owed = Math.max(0, p.grand_total - paid);
  // Mirrors get_supplier_summaries: a purchase is only a debt once goods have arrived.
  const isLiability = ["partial", "received"].includes(p.status);
  const canPay =
    !["draft", "cancelled"].includes(p.status) && owed > 0 && !!p.supplier_id;
  const location = rooms.find((r) => r.id === p.location_id)?.name ?? "—";

  const lines = items
    .map((i) => ({
      item_id: i.id,
      quantity: Math.floor(Number(qty[i.id] ?? 0)),
    }))
    .filter((l) => l.quantity > 0);

  async function doReceive() {
    setError("");
    if (lines.length === 0) {
      setError("Enter the quantity you received for at least one item.");
      return;
    }
    for (const l of lines) {
      const it = items.find((i) => i.id === l.item_id)!;
      if (l.quantity > it.qty_expected - it.qty_received) {
        setError(
          `You cannot receive more than is still expected for ${names[it.product_id] ?? "an item"}.`,
        );
        return;
      }
    }
    try {
      // The same receiptId is reused if this attempt fails mid-flight, so a
      // retry can never add the stock twice.
      const status = await receive.mutateAsync({
        purchaseId: id,
        receiptId,
        lines,
      });
      toast.success(
        status === "received"
          ? "Stock received. Purchase complete."
          : "Partial delivery recorded.",
      );
      setQty({});
      setReceiptId(crypto.randomUUID());
    } catch (err) {
      setError(
        purchasingError(
          err,
          "Could not receive the stock. Nothing was changed. Try again.",
        ),
      );
    }
  }

  async function change(status: "ordered" | "cancelled") {
    if (
      status === "cancelled" &&
      !confirm("Cancel this purchase? This cannot be undone.")
    )
      return;
    try {
      await setStatus.mutateAsync({ purchaseId: id, status });
      toast.success(
        status === "cancelled" ? "Purchase cancelled." : "Marked as ordered.",
      );
    } catch (err) {
      toast.error(purchasingError(err, "Could not update the purchase."));
    }
  }

  return (
    <div className="w-full space-y-4">
      <Link href="/purchases" className="btn btn-ghost btn-sm inline-flex">
        ← Purchases
      </Link>

      <div className="card p-4 sm:p-6 space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-display">
              {p.reference || `Purchase ${p.id.slice(0, 8)}`}
            </h1>
            <p
              className="text-sm"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              {p.supplier_id ? (
                <Link
                  className="underline"
                  href={`/suppliers/${p.supplier_id}`}
                >
                  {p.supplier_name}
                </Link>
              ) : (
                p.supplier_name
              )}{" "}
              ·{" "}
              {p.purchase_date
                ? formatDate(p.purchase_date)
                : formatDate(p.created_at)}{" "}
              · Deliver to {location}
            </p>
          </div>
          <StatusBadge status={p.status} />
        </div>
        {p.notes && <p className="text-sm">{p.notes}</p>}
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span style={{ color: "var(--color-ink-secondary)" }}>Invoice:</span>
          <select
            className="input w-48"
            aria-label="Invoice status"
            value={invStatus ?? p.invoice_status}
            onChange={(e) => {
              if (isInvoiceStatus(e.target.value)) setInvStatus(e.target.value);
            }}
          >
            {invoiceStatusChoices(p.invoice_status).map((st) => (
              <option key={st} value={st}>
                {INVOICE_STATUS_LABELS[st]}
              </option>
            ))}
          </select>
          <input
            className="input w-44"
            placeholder="No invoice yet"
            aria-label="Invoice reference"
            value={invRef ?? p.invoice_reference ?? ""}
            onChange={(e) => setInvRef(e.target.value)}
          />
          <input
            className="input w-40"
            type="date"
            aria-label="Invoice date"
            value={invDate ?? p.invoice_date ?? ""}
            onChange={(e) => setInvDate(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={
              setInvoice.isPending ||
              ((invRef === null ||
                invRef.trim() === (p.invoice_reference ?? "")) &&
                (invDate === null || invDate === (p.invoice_date ?? "")) &&
                (invStatus === null || invStatus === p.invoice_status))
            }
            onClick={() =>
              // Only the fields that were edited are sent; everything else stays as stored.
              setInvoice.mutate(
                {
                  purchaseId: id,
                  reference:
                    invRef !== null &&
                    invRef.trim() !== (p.invoice_reference ?? "")
                      ? invRef.trim()
                      : undefined,
                  date:
                    invDate !== null && invDate !== (p.invoice_date ?? "")
                      ? invDate || null
                      : undefined,
                  status:
                    invStatus !== null && invStatus !== p.invoice_status
                      ? invStatus
                      : undefined,
                },
                {
                  onSuccess: () => {
                    setInvRef(null);
                    setInvStatus(null);
                    setInvDate(null);
                    toast.success("Invoice details saved");
                  },
                  onError: (e) =>
                    toast.error(
                      purchasingError(
                        e,
                        "Could not save the invoice reference.",
                      ),
                    ),
                },
              )
            }
          >
            Save invoice
          </button>
        </div>
        <div className="flex flex-wrap gap-2 pt-2">
          {canEdit && (
            <Link
              href={`/purchases/new?edit=${id}`}
              className="btn btn-secondary btn-sm"
            >
              Edit
            </Link>
          )}
          {p.status === "draft" && (
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => change("ordered")}
            >
              Mark as ordered
            </button>
          )}
          {canEdit && payments.length === 0 && (
            <button
              className="btn btn-ghost btn-sm"
              style={{ color: "var(--color-danger)" }}
              onClick={() => change("cancelled")}
            >
              Cancel purchase
            </button>
          )}
        </div>
      </div>

      <div className="card p-4 sm:p-6 space-y-3">
        <h2 className="font-semibold">Items</h2>
        {items.map((i) => {
          const left = i.qty_expected - i.qty_received;
          const size = i.variant_id
            ? variants.find((v) => v.id === i.variant_id)?.size
            : null;
          return (
            <div
              key={i.id}
              className="flex flex-wrap items-center justify-between gap-2 text-sm py-2 border-b"
              style={{ borderColor: "var(--color-surface-2)" }}
            >
              <div className="min-w-0">
                <p className="font-medium">
                  {names[i.product_id] ?? "Product"}
                  {size ? ` · ${size}` : ""}
                </p>
                <p
                  className="text-xs"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  {i.unit_cost === null ? (
                    <span style={{ color: "var(--color-warning)" }}>
                      {i.qty_expected} × cost not entered yet
                    </span>
                  ) : (
                    <>
                      {i.qty_expected} × {formatCurrency(i.unit_cost)}
                      {i.discount > 0
                        ? ` − ${formatCurrency(i.discount)} discount`
                        : ""}
                    </>
                  )}{" "}
                  · received {i.qty_received}
                </p>
                {i.unit_cost === null && p.status !== "cancelled" && (
                  <div className="flex items-center gap-2 mt-1">
                    <input
                      className="input w-28"
                      inputMode="decimal"
                      placeholder="Unit cost"
                      aria-label={`Set cost for ${names[i.product_id] ?? "item"}`}
                      value={costText[i.id] ?? ""}
                      onChange={(e) =>
                        setCostText((c) => ({ ...c, [i.id]: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={
                        setCost.isPending ||
                        !(parseCostText(costText[i.id] ?? "") ?? 0)
                      }
                      onClick={() => {
                        const v = parseCostText(costText[i.id] ?? "");
                        if (!v) return;
                        setCost.mutate(
                          { poItemId: i.id, unitCost: v },
                          {
                            onSuccess: () =>
                              toast.success(
                                "Cost saved. Past costs are never overwritten.",
                              ),
                            onError: (e) =>
                              toast.error(
                                purchasingError(e, "Could not save the cost."),
                              ),
                          },
                        );
                      }}
                    >
                      Set cost
                    </button>
                  </div>
                )}
              </div>
              {canReceive && left > 0 ? (
                <div className="flex items-center gap-2">
                  <input
                    className="input w-24"
                    type="number"
                    min={0}
                    max={left}
                    step={1}
                    placeholder={`0–${left}`}
                    aria-label={`Quantity received now for ${names[i.product_id] ?? "item"}`}
                    value={qty[i.id] ?? ""}
                    onChange={(e) =>
                      setQty((q) => ({ ...q, [i.id]: e.target.value }))
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setQty((q) => ({ ...q, [i.id]: String(left) }))
                    }
                  >
                    All {left}
                  </button>
                </div>
              ) : (
                <span style={{ color: "var(--color-ink-tertiary)" }}>
                  {left === 0 ? "Fully received" : ""}
                </span>
              )}
            </div>
          );
        })}
        {p.status === "draft" && (
          <p
            className="text-sm pt-2"
            role="status"
            style={{ color: "var(--color-warning)" }}
          >
            This purchase is a draft, so goods cannot be received yet. Use
            &quot;Mark as ordered&quot; to confirm it first. Drafts add no stock
            and create nothing owed.
          </p>
        )}
        {canReceive && (
          <div className="space-y-2 pt-2">
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Only the quantities you enter above are added to stock in{" "}
              {location}.
            </p>
            {error && (
              <p
                className="text-sm"
                role="alert"
                style={{ color: "var(--color-danger)" }}
              >
                {error}
              </p>
            )}
            <button
              className="btn btn-primary"
              disabled={receive.isPending}
              onClick={doReceive}
            >
              {receive.isPending ? "Receiving…" : "Receive stock"}
            </button>
          </div>
        )}
      </div>

      <div className="card p-4 sm:p-6">
        <dl className="text-sm space-y-1">
          <div className="flex justify-between">
            <dt>Subtotal</dt>
            <dd>{formatCurrency(p.subtotal)}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Discount</dt>
            <dd>− {formatCurrency(p.discount)}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Tax</dt>
            <dd>{formatCurrency(p.tax)}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Transport / other</dt>
            <dd>{formatCurrency(p.other_charges)}</dd>
          </div>
          <div className="flex justify-between font-semibold text-base">
            <dt>Grand total</dt>
            <dd>{formatCurrency(p.grand_total)}</dd>
          </div>
          {isLiability ? (
            <>
              <div className="flex justify-between">
                <dt>Paid</dt>
                <dd>{formatCurrency(paid)}</dd>
              </div>
              <div className="flex justify-between font-medium">
                <dt>Still owed</dt>
                <dd
                  style={{
                    color: owed > 0 ? "var(--color-danger)" : undefined,
                  }}
                >
                  {formatCurrency(owed)}
                </dd>
              </div>
            </>
          ) : (
            <>
              {paid > 0 && (
                <div className="flex justify-between">
                  <dt>Paid in advance</dt>
                  <dd>{formatCurrency(paid)}</dd>
                </div>
              )}
              <div className="flex justify-between font-medium">
                <dt>Owed to supplier</dt>
                <dd>{formatCurrency(0)}</dd>
              </div>
              <p
                className="text-xs pt-1"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                {p.status === "cancelled"
                  ? "This purchase is cancelled, so nothing is owed."
                  : p.status === "draft"
                    ? "Draft: nothing is owed until it is ordered and the goods are received."
                    : `On order (${formatCurrency(p.grand_total)}). It becomes owed to the supplier when you receive the goods.`}
              </p>
            </>
          )}
        </dl>
        {canPay && (
          <button
            className="btn btn-primary btn-sm mt-3"
            onClick={() => setPayOpen(true)}
          >
            {isLiability
              ? "Pay supplier (full or part)"
              : "Pay in advance (full or part)"}
          </button>
        )}
      </div>

      {payments.length > 0 && (
        <section>
          <h2 className="font-semibold mb-2">Payments</h2>
          <div className="space-y-2">
            {payments.map((x) => (
              <div
                key={x.id}
                className="card px-4 py-3 flex justify-between text-sm"
              >
                <span>
                  {formatDate(x.paid_on)} · {x.method.toUpperCase()}
                  {x.reference ? ` · ${x.reference}` : ""}
                </span>
                <span className="font-medium">{formatCurrency(x.amount)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {p.supplier_id && (
        <PaymentModal
          shopId={shopId}
          supplierId={p.supplier_id}
          purchaseId={id}
          owed={owed}
          heading={
            isLiability
              ? undefined
              : "Paying in advance: the goods have not been received yet."
          }
          isOpen={payOpen}
          onClose={() => setPayOpen(false)}
        />
      )}
    </div>
  );
}
