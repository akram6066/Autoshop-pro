"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { useRooms } from "@/hooks/useRooms";
import { useTeam } from "@/hooks/useTeam";
import { useDebounce } from "@/hooks/useDebounce";
import { SearchBar } from "@/components/ui/SearchBar";
import { formatDayHeader, formatTime } from "@/lib/utils";
import { getMovementBadge } from "@/app/(shop)/inventory/_components/tracking/trackingHelpers";
import type { InventoryMovement } from "@/types/app";
import {
  fetchLedgerPage,
  LEDGER_PAGE_SIZE,
  type LedgerPage,
} from "./_lib/fetchLedger";
import {
  LEDGER_GROUPS,
  isShrinkage,
  localDayKey,
  type LedgerGroup,
} from "./_lib/ledgerFilters";

type Range = "today" | "7d" | "30d" | "all" | "custom";

const RANGES: { id: Range; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom" },
];

// Segmented control: one grey track, the active option is a raised "chip".
const segTrack =
  "rounded-xl p-1 gap-1 bg-[var(--color-surface-2)] border border-[var(--color-border-subtle)]";
const segItem =
  "whitespace-nowrap px-3.5 py-2 sm:py-1.5 rounded-lg text-xs font-medium text-center transition-colors";
const segOn =
  "bg-[var(--color-surface-0)] text-[var(--color-brand-600)] shadow-sm ring-1 ring-[var(--color-border)]";
const segOff =
  "text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)]";

function toDateInput(d?: Date) {
  if (!d) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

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

export default function StockLedgerPage() {
  const shopId = useAuthStore(selectShopId);
  const { data: rooms = [] } = useRooms(shopId);
  const { data: team = [] } = useTeam(shopId);

  const [range, setRange] = useState<Range>("7d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [group, setGroup] = useState<LedgerGroup>("ALL");
  const [roomId, setRoomId] = useState("");
  const [userId, setUserId] = useState("");
  const [search, setSearch] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const debounced = useDebounce(search, 300);

  const roomNames = useMemo(
    () => Object.fromEntries(rooms.map((r) => [r.id, r.name])),
    [rooms],
  );
  const teamNames = useMemo(
    () => Object.fromEntries(team.map((t) => [t.user_id, t.full_name])),
    [team],
  );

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

  // Inputs mirror the active preset; editing one switches to a custom range.
  const fromValue = range === "custom" ? customFrom : toDateInput(bounds.from);
  const toValue = range === "custom" ? customTo : toDateInput(bounds.to);

  function pickDate(which: "from" | "to", value: string) {
    if (range !== "custom") {
      setCustomFrom(fromValue);
      setCustomTo(toValue);
      setRange("custom");
    }
    if (which === "from") setCustomFrom(value);
    else setCustomTo(value);
  }

  const fromIso = bounds.from?.toISOString();
  const toIso = bounds.to?.toISOString();
  const term = debounced.trim();

  const {
    data,
    isLoading,
    isError,
    refetch,
    isFetching,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery<
    LedgerPage,
    Error,
    { pages: LedgerPage[] },
    unknown[],
    number
  >({
    queryKey: [
      "stock-ledger",
      shopId,
      group,
      fromIso ?? null,
      toIso ?? null,
      roomId || null,
      userId || null,
      term || null,
    ],
    initialPageParam: 0,
    getNextPageParam: (last, all) =>
      last.hasMore ? all.length * LEDGER_PAGE_SIZE : undefined,
    queryFn: ({ pageParam }) =>
      fetchLedgerPage({
        shopId: shopId!,
        group,
        from: fromIso,
        to: toIso,
        roomId: roomId || undefined,
        userId: userId || undefined,
        search: term || undefined,
        offset: pageParam,
        // Names are resolved at render time (see `rows`), never baked into the
        // cached pages: rooms/team load independently of this query.
        roomNames: {},
        teamNames: {},
      }),
    enabled: !!shopId,
    staleTime: 30_000,
  });

  const rows = useMemo(
    () =>
      (data?.pages.flatMap((p) => p.rows) ?? []).map((m) => ({
        ...m,
        performed_by_name: m.performed_by
          ? (teamNames[m.performed_by] ?? "Staff")
          : undefined,
        from_location_name: m.from_location_id
          ? roomNames[m.from_location_id]
          : undefined,
        to_location_name: m.to_location_id
          ? roomNames[m.to_location_id]
          : undefined,
      })),
    [data, roomNames, teamNames],
  );

  const days = useMemo(() => {
    const groups: { key: string; items: InventoryMovement[] }[] = [];
    for (const m of rows) {
      const key = localDayKey(m.created_at);
      const last = groups[groups.length - 1];
      if (last?.key === key) last.items.push(m);
      else groups.push({ key, items: [m] });
    }
    return groups;
  }, [rows]);

  const hasFilters =
    group !== "ALL" || !!roomId || !!userId || !!term || range !== "7d";

  // Filters hidden behind the phone "Filters" button (type tabs + search are always visible).
  const activeCount =
    (range !== "7d" ? 1 : 0) + (roomId ? 1 : 0) + (userId ? 1 : 0);

  function resetFilters() {
    setGroup("ALL");
    setRoomId("");
    setUserId("");
    setSearch("");
    setRange("7d");
    setCustomFrom("");
    setCustomTo("");
  }

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
        <div>
          <h1
            className="text-2xl font-semibold"
            style={{ color: "var(--color-ink-primary)" }}
          >
            Stock Ledger
          </h1>
          <p
            className="text-sm mt-0.5"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Every unit that came in or went out, shop-wide — newest first.
          </p>
        </div>
        <Link href="/inventory" className="btn btn-secondary btn-sm">
          Go to Products
        </Link>
      </div>

      {/* Filters */}
      <div className="card p-3 sm:p-4 mb-5 space-y-3">
        {/* Search (+ filters toggle on phones) */}
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <SearchBar
              value={search}
              onChange={setSearch}
              placeholder="Search product name or SKU…"
            />
          </div>
          <button
            type="button"
            onClick={() => setShowFilters((v) => !v)}
            aria-expanded={showFilters}
            aria-controls="ledger-secondary-filters"
            className="btn btn-secondary sm:hidden shrink-0 gap-1.5"
          >
            Filters
            {activeCount > 0 && (
              <span className="min-w-5 h-5 px-1 rounded-full bg-[var(--color-brand-600)] text-white text-[11px] font-semibold inline-flex items-center justify-center">
                {activeCount}
              </span>
            )}
          </button>
        </div>

        {/* Movement type: segmented control, full width, scrolls on small phones */}
        <div className="overflow-x-auto no-scrollbar">
          <div
            role="tablist"
            aria-label="Movement type"
            className={`${segTrack} flex w-full min-w-max sm:min-w-0`}
          >
            {LEDGER_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={group === g.id}
                onClick={() => setGroup(g.id)}
                className={`${segItem} flex-1 ${group === g.id ? segOn : segOff}`}
              >
                {g.label}
              </button>
            ))}
          </div>
        </div>

        {/* Date + location + staff: always visible on desktop, collapsible on phones */}
        <div
          id="ledger-secondary-filters"
          className={`${showFilters ? "block" : "hidden"} sm:block`}
        >
          <div className="flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-center">
            <div
              role="group"
              aria-label="Date range"
              className={`${segTrack} grid grid-cols-4 lg:flex`}
            >
              {RANGES.filter((r) => r.id !== "custom").map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setRange(r.id)}
                  aria-pressed={range === r.id}
                  className={`${segItem} ${range === r.id ? segOn : segOff}`}
                >
                  {r.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <input
                type="date"
                className="input !py-1.5 !text-xs min-w-0 flex-1 lg:w-36 lg:flex-none"
                value={fromValue}
                max={toValue || undefined}
                onChange={(e) => pickDate("from", e.target.value)}
                aria-label="From date"
              />
              <span
                aria-hidden
                className="text-xs"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                –
              </span>
              <input
                type="date"
                className="input !py-1.5 !text-xs min-w-0 flex-1 lg:w-36 lg:flex-none"
                value={toValue}
                min={fromValue || undefined}
                onChange={(e) => pickDate("to", e.target.value)}
                aria-label="To date"
              />
            </div>

            {(rooms.length > 1 || team.length > 1) && (
              <div className="grid grid-cols-2 gap-2 lg:flex">
                {rooms.length > 1 && (
                  <select
                    className="input !py-1.5 !text-xs w-full lg:w-auto"
                    value={roomId}
                    onChange={(e) => setRoomId(e.target.value)}
                    aria-label="Filter by location"
                  >
                    <option value="">All locations</option>
                    {rooms.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                )}
                {team.length > 1 && (
                  <select
                    className="input !py-1.5 !text-xs w-full lg:w-auto"
                    value={userId}
                    onChange={(e) => setUserId(e.target.value)}
                    aria-label="Filter by staff"
                  >
                    <option value="">All staff</option>
                    {team.map((t) => (
                      <option key={t.user_id} value={t.user_id}>
                        {t.full_name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            {hasFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="btn btn-ghost btn-sm text-xs lg:ml-auto"
              >
                Reset filters
              </button>
            )}
          </div>
        </div>
      </div>

      {isLoading && (
        <div className="space-y-3">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-16 rounded-xl animate-pulse-soft"
              style={{ background: "var(--color-skeleton-subtle)" }}
            />
          ))}
        </div>
      )}

      {isError && (
        <div className="card p-8 text-center border-danger/30 bg-danger/5">
          <p className="font-semibold text-danger">
            Couldn&apos;t load the stock ledger
          </p>
          <p className="text-xs mt-1 mb-4 text-[var(--color-ink-secondary)]">
            This page needs a connection. Movements made offline appear here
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

      {!isLoading && !isError && rows.length === 0 && (
        <div className="card p-10 text-center">
          <p className="font-medium mb-1">No stock movements found</p>
          <p className="text-sm text-[var(--color-ink-tertiary)]">
            {hasFilters
              ? "Try a wider date range or different filters."
              : "Restocks, sales, transfers and adjustments will be listed here."}
          </p>
          {hasFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="btn btn-secondary btn-sm mt-4"
            >
              Reset filters
            </button>
          )}
        </div>
      )}

      {!isLoading && !isError && rows.length > 0 && (
        <div className="space-y-6" aria-busy={isFetching}>
          {days.map((day) => (
            <section key={day.key}>
              <h2
                className="text-sm font-semibold mb-2 sticky top-[var(--header-offset)] z-10 transition-[top] duration-200 py-1.5 bg-[var(--color-surface-1)]"
                style={{ color: "var(--color-ink-primary)" }}
              >
                {formatDayHeader(`${day.key}T00:00`)}
                <span className="ml-2 font-normal text-xs text-[var(--color-ink-tertiary)]">
                  {day.items.length} movement{day.items.length === 1 ? "" : "s"}
                </span>
              </h2>
              <ul className="card divide-y divide-[var(--color-border-subtle)] overflow-hidden">
                {day.items.map((m) => (
                  <LedgerItem key={m.id} m={m} />
                ))}
              </ul>
            </section>
          ))}

          {hasNextPage && (
            <div className="text-center">
              <button
                type="button"
                onClick={() => fetchNextPage()}
                disabled={isFetchingNextPage}
                className="btn btn-secondary btn-sm"
              >
                {isFetchingNextPage ? "Loading…" : "Load older movements"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function LedgerItem({ m }: { m: InventoryMovement }) {
  const badge = getMovementBadge(m);
  const positive = m.quantity > 0;
  const qtyColor = isShrinkage(m.movement_type)
    ? "text-danger"
    : positive
      ? "text-success"
      : "text-brand-600 dark:text-brand-400";

  // quantity_before/after are the product's shop-wide totals, not the
  // balance of one room, so label them as such.
  const hasBalance =
    m.quantity_before !== null &&
    m.quantity_before !== undefined &&
    m.quantity_after !== null &&
    m.quantity_after !== undefined;

  return (
    <li className="p-4 grid gap-3 md:grid-cols-[5rem_minmax(0,1.4fr)_minmax(0,1.6fr)_9rem] md:items-center">
      {/* When */}
      <div className="text-sm">
        <p className="font-medium tabular-nums text-[var(--color-ink-primary)]">
          {formatTime(m.created_at)}
        </p>
      </div>

      {/* What */}
      <div className="min-w-0">
        <Link
          href={m.product_id ? `/inventory/${m.product_id}` : "/inventory"}
          className="font-medium truncate block hover:underline"
          style={{ color: "var(--color-brand-600)" }}
        >
          {m.product_name}
          {m.variant_size ? ` · ${m.variant_size}` : ""}
        </Link>
        <p className="text-xs text-[var(--color-ink-tertiary)] truncate">
          {m.sku ? (
            <span style={{ fontFamily: "var(--font-mono)" }}>{m.sku}</span>
          ) : (
            "No SKU"
          )}
        </p>
      </div>

      {/* Why / where / who */}
      <div className="min-w-0 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className={`px-2 py-0.5 rounded-md text-[11px] font-bold ${badge.badgeBg} ${badge.badgeColor}`}
          >
            {badge.label}
          </span>
          {m.reason && (
            <span className="text-[var(--color-ink-primary)] font-medium truncate">
              — {m.reason}
            </span>
          )}
        </div>
        <p className="text-[var(--color-ink-secondary)] mt-0.5 truncate">
          {badge.locationText}
          {m.performed_by_name ? ` • by ${m.performed_by_name}` : ""}
        </p>
      </div>

      {/* How many */}
      <div className="flex items-baseline justify-between md:flex-col md:items-end gap-0.5">
        <span
          className={`text-base font-black tracking-tight tabular-nums ${qtyColor}`}
        >
          {positive ? "+" : ""}
          {m.quantity}
          <span className="text-xs font-semibold ml-1">
            unit{Math.abs(m.quantity) === 1 ? "" : "s"}
          </span>
        </span>
        {hasBalance && (
          <span className="text-[11px] font-mono text-[var(--color-ink-secondary)] text-right">
            <span className="mr-1 opacity-70">Total:</span>
            {m.quantity_before} →{" "}
            <strong className="text-[var(--color-ink-primary)]">
              {m.quantity_after}
            </strong>
          </span>
        )}
      </div>
    </li>
  );
}
