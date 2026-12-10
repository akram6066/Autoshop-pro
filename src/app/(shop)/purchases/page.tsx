"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { usePurchases, type PurchaseStatus } from "@/hooks/usePurchasing";
import { SearchBar } from "@/components/ui/SearchBar";
import { StatusBadge } from "@/components/purchasing/StatusBadge";
import { formatCurrency, formatDate } from "@/lib/utils";

const STATUSES: Array<[PurchaseStatus | "all", string]> = [
  ["all", "All"],
  ["draft", "Draft"],
  ["ordered", "Ordered"],
  ["partial", "Partly received"],
  ["received", "Received"],
  ["cancelled", "Cancelled"],
];

import { smartFilter } from "@/lib/search/smartSearch";

export default function PurchasesPage() {
  const shopId = useAuthStore(selectShopId);
  const { data: purchases = [], isLoading, isError } = usePurchases(shopId);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<PurchaseStatus | "all">("all");

  const rows = useMemo(() => {
    // Words in any order across supplier and invoice reference.
    return smartFilter(
      purchases.filter((p) => status === "all" || p.status === status),
      search,
      (p) => [p.supplier_name, p.reference],
      (p) => p.supplier_name,
    );
  }, [purchases, search, status]);

  return (
    <div className="w-full">
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <h1 className="text-2xl font-display">Purchases</h1>
          <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
            Stock is added only when you mark a purchase as received. You can
            still add stock by hand from Inventory.
          </p>
        </div>
        <Link href="/purchases/new" className="btn btn-primary">
          New purchase
        </Link>
      </div>

      <div className="flex flex-col sm:flex-row gap-2 mb-4">
        <div className="flex-1">
          <SearchBar
            value={search}
            onChange={setSearch}
            placeholder="Search supplier or invoice number…"
          />
        </div>
        <select
          className="input sm:w-44"
          value={status}
          onChange={(e) => setStatus(e.target.value as PurchaseStatus | "all")}
          aria-label="Filter by status"
        >
          {STATUSES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>

      {isLoading ? (
        <div className="card p-8 text-center text-sm">Loading purchases…</div>
      ) : isError ? (
        <div className="card p-8 text-center">
          <p className="font-medium" style={{ color: "var(--color-danger)" }}>
            Could not load purchases
          </p>
          <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
            Purchases need an internet connection. Check it and refresh.
          </p>
        </div>
      ) : rows.length === 0 ? (
        <div className="card p-12 text-center">
          <p
            className="text-lg"
            style={{ color: "var(--color-ink-secondary)" }}
          >
            {purchases.length === 0 ? "No purchases yet" : "No purchases match"}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map((p) => (
            <Link
              key={p.id}
              href={`/purchases/${p.id}`}
              className="card px-4 py-3 flex items-center justify-between gap-3"
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium truncate">{p.supplier_name}</p>
                <p
                  className="text-xs truncate"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  {[
                    p.reference,
                    p.purchase_date
                      ? formatDate(p.purchase_date)
                      : formatDate(p.created_at),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <StatusBadge status={p.status} />
              <p className="font-medium">{formatCurrency(p.grand_total)}</p>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
