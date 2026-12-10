"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import {
  useSuppliers,
  useSupplierSummaries,
  usePurchases,
  type Supplier,
} from "@/hooks/usePurchasing";
import { SearchBar } from "@/components/ui/SearchBar";
import { SupplierFormModal } from "@/components/purchasing/SupplierFormModal";
import { PaymentModal } from "@/components/purchasing/PaymentModal";
import { formatCurrency } from "@/lib/utils";

type Filter = "all" | "active" | "inactive" | "owing";

import { smartFilter, phoneFields } from "@/lib/search/smartSearch";

export default function SuppliersPage() {
  const shopId = useAuthStore(selectShopId);
  const { data: suppliers = [], isLoading, isError } = useSuppliers(shopId);
  const { data: summaries = {} } = useSupplierSummaries(shopId);
  const { data: purchases = [] } = usePurchases(shopId);
  // "On order" = confirmed purchases not yet received. Not a debt (the owed figure only counts
  // partial/received purchases); shown separately so an order is visible without inflating debt.
  const onOrder = useMemo(() => {
    const out: Record<string, number> = {};
    for (const p of purchases) {
      if (p.status === "ordered" && p.supplier_id) {
        out[p.supplier_id] =
          (out[p.supplier_id] ?? 0) + Number(p.grand_total ?? 0);
      }
    }
    return out;
  }, [purchases]);
  const totalOnOrder = Object.values(onOrder).reduce((a, n) => a + n, 0);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [open, setOpen] = useState(false);
  const [paying, setPaying] = useState<Supplier | null>(null);

  const rows = useMemo(() => {
    const byFilter = suppliers.filter((s) => {
      if (filter === "active" && !s.is_active) return false;
      if (filter === "inactive" && s.is_active) return false;
      if (filter === "owing" && !((summaries[s.id]?.outstanding ?? 0) > 0))
        return false;
      return true;
    });
    // Words in any order across name, contact, phone and email.
    return smartFilter(
      byFilter,
      search,
      (s) => [s.name, s.contact_person, s.email, ...phoneFields(s.phone)],
      (s) => s.name,
    );
  }, [suppliers, summaries, search, filter]);

  const totalOwed = Object.values(summaries).reduce(
    (a, s) => a + Math.max(0, s.outstanding),
    0,
  );

  return (
    <div className="w-full">
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <h1 className="text-2xl font-display">Suppliers</h1>
          <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
            Optional: you only need suppliers if you record purchases.
            {totalOwed > 0 && (
              <> You owe suppliers {formatCurrency(totalOwed)}.</>
            )}
            {totalOnOrder > 0 && (
              <>
                {" "}
                {formatCurrency(totalOnOrder)} is on order (not owed until
                received).
              </>
            )}
          </p>
        </div>
        <button
          className="btn btn-primary"
          onClick={() => {
            setEditing(null);
            setOpen(true);
          }}
        >
          Add supplier
        </button>
      </div>

      <div className="flex flex-col sm:flex-row gap-2 mb-4">
        <div className="flex-1">
          <SearchBar
            value={search}
            onChange={setSearch}
            placeholder="Search name, contact, phone…"
          />
        </div>
        <select
          className="input sm:w-44"
          value={filter}
          onChange={(e) => setFilter(e.target.value as Filter)}
          aria-label="Filter suppliers"
        >
          <option value="all">All suppliers</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="owing">We owe money</option>
        </select>
      </div>

      {isLoading ? (
        <div className="card p-8 text-center text-sm">Loading suppliers…</div>
      ) : isError ? (
        <div className="card p-8 text-center">
          <p className="font-medium" style={{ color: "var(--color-danger)" }}>
            Could not load suppliers
          </p>
          <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
            Suppliers need an internet connection. Check it and refresh.
          </p>
        </div>
      ) : rows.length === 0 ? (
        <div className="card p-12 text-center">
          <p
            className="text-lg mb-1"
            style={{ color: "var(--color-ink-secondary)" }}
          >
            {suppliers.length === 0 ? "No suppliers yet" : "No suppliers match"}
          </p>
          {suppliers.length === 0 && (
            <p
              className="text-sm"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Add a supplier to record what you buy and what you owe.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map((s) => {
            const sum = summaries[s.id];
            return (
              <div
                key={s.id}
                className="card px-4 py-3 flex items-center justify-between gap-3"
              >
                <Link href={`/suppliers/${s.id}`} className="min-w-0 flex-1">
                  <p className="font-medium truncate">
                    {s.name}
                    {!s.is_active && (
                      <span
                        className="ml-2 text-xs"
                        style={{ color: "var(--color-ink-tertiary)" }}
                      >
                        (inactive)
                      </span>
                    )}
                  </p>
                  <p
                    className="text-xs truncate"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {[s.contact_person, s.phone].filter(Boolean).join(" · ") ||
                      "No contact details"}
                  </p>
                </Link>
                <div className="text-right text-sm">
                  <p
                    style={{
                      color:
                        (sum?.outstanding ?? 0) > 0
                          ? "var(--color-danger)"
                          : "var(--color-ink-secondary)",
                    }}
                  >
                    {sum ? formatCurrency(Math.max(0, sum.outstanding)) : "—"}
                  </p>
                  <p
                    className="text-xs"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    owed
                  </p>
                  {(onOrder[s.id] ?? 0) > 0 && (
                    <p
                      className="text-xs"
                      style={{ color: "var(--color-ink-tertiary)" }}
                    >
                      {formatCurrency(onOrder[s.id])} on order
                    </p>
                  )}
                </div>
                {(sum?.outstanding ?? 0) > 0 && (
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => setPaying(s)}
                  >
                    Pay
                  </button>
                )}
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setEditing(s);
                    setOpen(true);
                  }}
                >
                  Edit
                </button>
              </div>
            );
          })}
        </div>
      )}

      <SupplierFormModal
        shopId={shopId}
        supplier={editing}
        isOpen={open}
        onClose={() => setOpen(false)}
      />
      <PaymentModal
        shopId={shopId}
        supplierId={paying?.id ?? ""}
        owed={paying ? Math.max(0, summaries[paying.id]?.outstanding ?? 0) : 0}
        heading={paying ? `Paying ${paying.name}` : undefined}
        isOpen={!!paying}
        onClose={() => setPaying(null)}
      />
    </div>
  );
}
