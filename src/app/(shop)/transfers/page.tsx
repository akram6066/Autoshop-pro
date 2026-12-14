"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { SearchBar } from "@/components/ui/SearchBar";
import { useCan } from "@/hooks/useCan";
import { useTransferDestinations } from "@/hooks/useShopTransferRequests";
import { SendToShopModal } from "./_components/SendToShopModal";
import { TransferRequestsPanel } from "./_components/TransferRequestsPanel";
import { useDebounce } from "@/hooks/useDebounce";
import {
  fetchTransfers,
  TRANSFER_LIMIT,
  type TransferRow,
} from "./_lib/fetchTransfers";

type Range = "all" | "today" | "7d" | "30d" | "custom";

const RANGES: { id: Range; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "7d", label: "Last 7 days" },
  { id: "30d", label: "Last 30 days" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom" },
];

// Exact, absolute formats — never "3d ago".
const dayLong = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});
const timeFmt = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const dayKey = (iso: string) => new Date(iso).toLocaleDateString("en-CA"); // local YYYY-MM-DD

function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function endOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
}

export default function TransfersPage() {
  const shopId = useAuthStore(selectShopId);
  const [range, setRange] = useState<Range>("30d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [search, setSearch] = useState("");
  const debounced = useDebounce(search, 200);
  const canTransfer = useCan("adjust_stock");
  const { data: destinations = [] } = useTransferDestinations(
    shopId,
    canTransfer,
  );
  const [sendOpen, setSendOpen] = useState(false);

  // Bounds are derived from the chosen range; the query key uses the day, not
  // the millisecond, so it doesn't refetch on every render.
  const bounds = useMemo(() => {
    const now = new Date();
    if (range === "today") return { from: startOfDay(now), to: endOfDay(now) };
    if (range === "7d") {
      const f = new Date(now);
      f.setDate(f.getDate() - 6);
      return { from: startOfDay(f), to: endOfDay(now) };
    }
    if (range === "30d") {
      const f = new Date(now);
      f.setDate(f.getDate() - 29);
      return { from: startOfDay(f), to: endOfDay(now) };
    }
    if (range === "custom") {
      return {
        from: customFrom
          ? startOfDay(new Date(`${customFrom}T00:00`))
          : undefined,
        to: customTo ? endOfDay(new Date(`${customTo}T00:00`)) : undefined,
      };
    }
    return { from: undefined, to: undefined };
  }, [range, customFrom, customTo]);

  const fromIso = bounds.from?.toISOString();
  const toIso = bounds.to?.toISOString();

  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ["stock-transfers", shopId, fromIso ?? null, toIso ?? null],
    queryFn: () =>
      fetchTransfers({ shopId: shopId!, from: fromIso, to: toIso }),
    enabled: !!shopId,
    staleTime: 30_000,
  });

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    const terms = debounced.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return all;
    return all.filter((r) => {
      const hay = [
        r.productName,
        r.variantSize,
        r.sku,
        r.fromRoom,
        r.toRoom,
        r.fromShop,
        r.toShop,
        r.by,
        r.reason,
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [data, debounced]);

  const days = useMemo(() => {
    const groups: { key: string; label: string; items: TransferRow[] }[] = [];
    for (const r of rows) {
      const key = dayKey(r.at);
      const last = groups[groups.length - 1];
      if (last?.key === key) last.items.push(r);
      else
        groups.push({ key, label: dayLong.format(new Date(r.at)), items: [r] });
    }
    return groups;
  }, [rows]);

  const units = rows.reduce((s, r) => s + r.quantity, 0);
  const transferCount = new Set(rows.map((r) => r.transferId)).size;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <h1
          className="text-2xl font-semibold"
          style={{ color: "var(--color-ink-primary)" }}
        >
          Transfer History
        </h1>
        <div className="flex flex-wrap items-center gap-2">
          {canTransfer && destinations.length > 0 && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setSendOpen(true)}
            >
              Send to another shop
            </button>
          )}
          <Link href="/inventory" className="btn btn-secondary btn-sm">
            Go to Inventory to transfer stock
          </Link>
        </div>
      </div>

      <TransferRequestsPanel />
      {sendOpen && shopId && (
        <SendToShopModal
          shopId={shopId}
          destinations={destinations}
          onClose={() => setSendOpen(false)}
        />
      )}

      {/* Filters */}
      <div className="card p-4 mb-5 space-y-3">
        <SearchBar
          value={search}
          onChange={setSearch}
          placeholder="Search product, SKU, size, location, person or note…"
        />
        <div className="flex flex-wrap items-center gap-2">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setRange(r.id)}
              aria-pressed={range === r.id}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                range === r.id
                  ? "bg-[var(--color-brand-50)] dark:bg-brand-500/10 text-brand-600 dark:text-brand-400 border-brand-200 dark:border-brand-500/20"
                  : "border-[var(--color-border)] text-[var(--color-ink-secondary)] hover:bg-[var(--color-surface-2)]"
              }`}
            >
              {r.label}
            </button>
          ))}
          {range === "custom" && (
            <div className="flex items-center gap-2 text-xs">
              <input
                type="date"
                className="input !py-1 !text-xs"
                value={customFrom}
                max={customTo || undefined}
                onChange={(e) => setCustomFrom(e.target.value)}
                aria-label="From date"
              />
              <span style={{ color: "var(--color-ink-tertiary)" }}>to</span>
              <input
                type="date"
                className="input !py-1 !text-xs"
                value={customTo}
                min={customFrom || undefined}
                onChange={(e) => setCustomTo(e.target.value)}
                aria-label="To date"
              />
            </div>
          )}
        </div>
      </div>

      {isLoading && (
        <div className="space-y-3">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-20 rounded-xl animate-pulse-soft"
              style={{ background: "var(--color-skeleton-subtle)" }}
            />
          ))}
        </div>
      )}

      {isError && (
        <div className="card p-8 text-center border-danger/30 bg-danger/5">
          <p className="font-semibold text-danger">
            Couldn&apos;t load transfer history
          </p>
          <p className="text-xs mt-1 mb-4 text-[var(--color-ink-secondary)]">
            This page needs a connection. Transfers made offline appear here
            once they sync.
          </p>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => refetch()}
          >
            Retry
          </button>
        </div>
      )}

      {!isLoading && !isError && (
        <>
          <div className="grid grid-cols-2 gap-3 mb-5 max-w-md">
            <Stat label="Transfers" value={transferCount} />
            <Stat label="Units moved" value={units} />
          </div>

          {rows.length === 0 ? (
            <div className="card p-10 text-center">
              <p className="font-medium mb-1">No transfers found</p>
              <p className="text-sm text-[var(--color-ink-tertiary)]">
                {debounced || range !== "all"
                  ? "Try a wider date range or a different search."
                  : "Stock moved between locations will be listed here."}
              </p>
            </div>
          ) : (
            <div className="space-y-6" aria-busy={isFetching}>
              {days.map((day) => (
                <section key={day.key}>
                  <h2
                    className="text-sm font-semibold mb-2 sticky top-[var(--header-offset)] z-10 transition-[top] duration-200 py-1.5 bg-[var(--color-surface-1)]"
                    style={{ color: "var(--color-ink-primary)" }}
                  >
                    {day.label}
                    <span className="ml-2 font-normal text-xs text-[var(--color-ink-tertiary)]">
                      {day.items.length} item{day.items.length === 1 ? "" : "s"}
                    </span>
                  </h2>
                  <ul className="card divide-y divide-[var(--color-border-subtle)] overflow-hidden">
                    {day.items.map((r) => (
                      <TransferItem key={r.key} row={r} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {data?.truncated && (
            <p className="mt-4 text-xs text-center text-[var(--color-warning)]">
              Showing the latest {TRANSFER_LIMIT} transfers. Choose a shorter
              date range to see older ones.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="card p-3">
      <p className="text-xs text-[var(--color-ink-tertiary)]">{label}</p>
      <p className="text-xl font-semibold tabular-nums">
        {value.toLocaleString()}
      </p>
    </div>
  );
}

function Place({ room, shop }: { room: string; shop: string | null }) {
  return (
    <span className="min-w-0">
      <span className="font-medium text-[var(--color-ink-primary)]">
        {room}
      </span>
      {shop && (
        <span className="block text-[11px] text-[var(--color-ink-tertiary)] truncate">
          {shop}
        </span>
      )}
    </span>
  );
}

function TransferItem({ row: r }: { row: TransferRow }) {
  const when = new Date(r.at);
  return (
    <li className="p-4 grid gap-3 md:grid-cols-[9rem_minmax(0,1.2fr)_minmax(0,1.6fr)_minmax(0,1fr)] md:items-center">
      {/* When — exact date and time */}
      <div className="text-sm">
        <p className="font-medium tabular-nums text-[var(--color-ink-primary)]">
          {timeFmt.format(when)}
        </p>
        <p className="text-xs text-[var(--color-ink-tertiary)] tabular-nums">
          {when.toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
          })}
        </p>
      </div>

      {/* What */}
      <div className="min-w-0">
        <p className="font-medium truncate text-[var(--color-ink-primary)]">
          {r.productName}
          {r.variantSize ? ` · ${r.variantSize}` : ""}
        </p>
        <p className="text-xs text-[var(--color-ink-tertiary)] truncate">
          {r.sku ? (
            <span style={{ fontFamily: "var(--font-mono)" }}>{r.sku}</span>
          ) : (
            "No SKU"
          )}
          {" · "}
          <span className="font-semibold text-[var(--color-ink-secondary)]">
            {r.quantity} unit{r.quantity === 1 ? "" : "s"}
          </span>
        </p>
      </div>

      {/* From → To */}
      <div className="flex items-center gap-2 text-sm min-w-0">
        <Place room={r.fromRoom} shop={r.fromShop} />
        <svg
          width="16"
          height="16"
          fill="none"
          viewBox="0 0 24 24"
          aria-label="moved to"
          className="shrink-0 text-[var(--color-brand-500)]"
        >
          <path
            d="M5 12h14m-5-5l5 5-5 5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <Place room={r.toRoom} shop={r.toShop} />
        {r.direction !== "move" && (
          <span className="badge badge-neutral shrink-0">
            {r.direction === "out" ? "Sent out" : "Received"}
          </span>
        )}
      </div>

      {/* Who / why */}
      <div className="text-xs min-w-0">
        <p className="text-[var(--color-ink-secondary)] truncate">
          By <span className="font-medium">{r.by}</span>
        </p>
        {r.reason && (
          <p
            className="text-[var(--color-ink-tertiary)] line-clamp-2"
            title={r.reason}
          >
            {r.reason}
          </p>
        )}
      </div>
    </li>
  );
}
