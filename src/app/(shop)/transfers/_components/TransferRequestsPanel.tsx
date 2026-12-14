"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useAuthStore, selectShopId, selectUser } from "@/stores/authStore";
import { useRooms } from "@/hooks/useRooms";
import { useCan } from "@/hooks/useCan";
import {
  useApproveShopTransfer,
  useCancelShopTransfer,
  useRejectShopTransfer,
  useShopTransferRequests,
  type ShopTransferRequest,
  type TransferRequestStatus,
} from "@/hooks/useShopTransferRequests";

const STATUS_STYLE: Record<
  TransferRequestStatus,
  { label: string; bg: string; fg: string }
> = {
  pending: {
    label: "Waiting",
    bg: "var(--color-warning-light, #fef3c7)",
    fg: "var(--color-warning, #b45309)",
  },
  approved: {
    label: "Approved",
    bg: "var(--color-success-light, #dcfce7)",
    fg: "var(--color-success, #15803d)",
  },
  rejected: {
    label: "Rejected",
    bg: "var(--color-danger-light, #fee2e2)",
    fg: "var(--color-danger, #b91c1c)",
  },
  cancelled: {
    label: "Cancelled",
    bg: "var(--color-surface-2)",
    fg: "var(--color-ink-tertiary)",
  },
};

const when = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

type Tab = "incoming" | "sent";

/**
 * Shop-to-shop requests: what other shops want to send here (approve / reject) and what this
 * shop asked to send (cancel while waiting). Owners see every step of both.
 */
export function TransferRequestsPanel() {
  const shopId = useAuthStore(selectShopId);
  const me = useAuthStore(selectUser)?.id ?? null;
  const isOwner = useAuthStore((s) => s.role === "owner");
  const canApprove = useCan("approve_transfers");
  const {
    data: rows = [],
    isLoading,
    isError,
  } = useShopTransferRequests(shopId);
  const [tab, setTab] = useState<Tab>("incoming");

  const incoming = rows.filter((r) => r.to_shop_id === shopId);
  const sent = rows.filter((r) => r.from_shop_id === shopId);
  const waiting = incoming.filter((r) => r.status === "pending").length;
  const list = tab === "incoming" ? incoming : sent;

  if (!shopId || (isLoading === false && !isError && rows.length === 0)) {
    return null;
  }

  return (
    <section className="card mb-6 overflow-hidden" aria-label="Shop requests">
      <header
        className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
        style={{ borderBottom: "1px solid var(--color-border-subtle)" }}
      >
        <h2
          className="text-sm font-semibold"
          style={{ color: "var(--color-ink-primary)" }}
        >
          Shop-to-shop requests
        </h2>
        <div
          role="tablist"
          className="inline-flex rounded-lg p-0.5 gap-0.5"
          style={{ background: "var(--color-surface-2)" }}
        >
          {(
            [
              ["incoming", `Incoming${waiting ? ` (${waiting})` : ""}`],
              ["sent", "Sent"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`px-3 py-1 rounded-md text-xs font-medium ${
                tab === id
                  ? "bg-[var(--color-surface-0)] shadow-sm text-[var(--color-brand-600)]"
                  : "text-[var(--color-ink-secondary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {isError && (
        <p className="p-4 text-sm" style={{ color: "var(--color-danger)" }}>
          Couldn&apos;t load requests. This needs a connection.
        </p>
      )}
      {!isError && list.length === 0 && (
        <p
          className="p-4 text-sm"
          style={{ color: "var(--color-ink-tertiary)" }}
        >
          {tab === "incoming"
            ? "No other shop is sending stock here."
            : "You haven't sent any requests."}
        </p>
      )}

      <ul
        className="divide-y"
        style={{ borderColor: "var(--color-border-subtle)" }}
      >
        {list.map((r) => (
          <RequestRow
            key={r.id}
            r={r}
            incoming={tab === "incoming"}
            canDecide={canApprove}
            canCancel={r.requested_by === me || isOwner}
          />
        ))}
      </ul>
    </section>
  );
}

function RequestRow({
  r,
  incoming,
  canDecide,
  canCancel,
}: {
  r: ShopTransferRequest;
  incoming: boolean;
  canDecide: boolean;
  canCancel: boolean;
}) {
  const shopId = useAuthStore(selectShopId);
  const { data: rooms = [] } = useRooms(incoming ? shopId : null);
  const approve = useApproveShopTransfer();
  const reject = useRejectShopTransfer();
  const cancel = useCancelShopTransfer();
  const [roomId, setRoomId] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  const st = STATUS_STYLE[r.status];
  const busy = approve.isPending || reject.isPending || cancel.isPending;
  const pending = r.status === "pending";

  async function run(fn: () => Promise<unknown>, ok: string) {
    setError("");
    try {
      await fn();
      toast.success(ok);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    }
  }

  return (
    <li className="px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p
            className="text-[13px] font-medium leading-snug break-words"
            style={{ color: "var(--color-ink-primary)" }}
          >
            <span className="tabular-nums">{r.quantity} ×</span>{" "}
            {r.product_name}
            {r.variant_size ? ` · ${r.variant_size}` : ""}
          </p>
          <p
            className="text-[11px] mt-0.5"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            {r.from_shop_name} ({r.from_room_name}) → {r.to_shop_name}
            {r.dest_room_name ? ` (${r.dest_room_name})` : ""}
          </p>
          <p
            className="text-[11px] mt-0.5"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Requested by {r.requested_by_name} ·{" "}
            {when.format(new Date(r.requested_at))}
            {r.decided_at && r.decided_by_name
              ? ` · ${st.label} by ${r.decided_by_name}, ${when.format(new Date(r.decided_at))}`
              : ""}
          </p>
          {r.reason && (
            <p
              className="text-[11px] mt-0.5 line-clamp-2 break-words"
              style={{ color: "var(--color-ink-tertiary)" }}
              title={r.reason}
            >
              Note: {r.reason}
            </p>
          )}
          {r.decision_note && (
            <p
              className="text-[11px] mt-0.5 break-words"
              style={{ color: "var(--color-ink-secondary)" }}
            >
              Reason: {r.decision_note}
            </p>
          )}
        </div>
        <span
          className="text-[11px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap"
          style={{ background: st.bg, color: st.fg }}
        >
          {st.label}
        </span>
      </div>

      {pending && incoming && canDecide && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!rejecting ? (
            <>
              <select
                className="input !py-1.5 !text-xs w-auto"
                value={roomId}
                onChange={(e) => setRoomId(e.target.value)}
                aria-label="Receive into location"
              >
                <option value="">Receive into…</option>
                {rooms.map((room) => (
                  <option key={room.id} value={room.id}>
                    {room.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!roomId || busy}
                onClick={() =>
                  run(
                    () =>
                      approve.mutateAsync({
                        requestId: r.id,
                        destRoomId: roomId,
                      }),
                    "Approved. The stock was moved.",
                  )
                }
              >
                {approve.isPending ? "Approving…" : "Approve"}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => setRejecting(true)}
              >
                Reject
              </button>
            </>
          ) : (
            <>
              <input
                className="input !py-1.5 !text-xs flex-1 min-w-40"
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Reason (optional)"
                aria-label="Reason for rejecting"
              />
              <button
                type="button"
                className="btn btn-sm"
                style={{ background: "var(--color-danger)", color: "#fff" }}
                disabled={busy}
                onClick={() =>
                  run(
                    () =>
                      reject.mutateAsync({
                        requestId: r.id,
                        note: note.trim(),
                      }),
                    "Request rejected.",
                  )
                }
              >
                {reject.isPending ? "Rejecting…" : "Confirm reject"}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setRejecting(false)}
              >
                Back
              </button>
            </>
          )}
        </div>
      )}

      {pending && !incoming && canCancel && (
        <div className="mt-3">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() =>
              run(() => cancel.mutateAsync(r.id), "Request cancelled.")
            }
          >
            {cancel.isPending ? "Cancelling…" : "Cancel request"}
          </button>
        </div>
      )}

      {error && (
        <p className="mt-2 text-xs" style={{ color: "var(--color-danger)" }}>
          {error}
        </p>
      )}
    </li>
  );
}
