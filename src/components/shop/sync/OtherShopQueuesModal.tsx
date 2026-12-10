"use client";

import { Modal } from "@/components/ui/Modal";
import type { OtherShopQueue } from "@/lib/sync/queue";

/**
 * "Work held in other shops": the signed-in user's OWN unsynced operations in
 * shops other than the active one. Presentational. Only two actions exist:
 * export (a read-only copy) and retry, which the lib refuses unless the server
 * confirms the user is a member of that shop right now. There is no discard.
 */
export function OtherShopQueuesModal({
  items,
  shopName,
  busyShopId,
  onExport,
  onRetry,
  onClose,
}: {
  items: OtherShopQueue[];
  shopName: (shopId: string) => string;
  busyShopId: string | null;
  onExport: (shopId: string) => void;
  onRetry: (shopId: string) => void;
  onClose: () => void;
}) {
  return (
    <Modal isOpen onClose={onClose} title="Work held in other shops">
      <div className="space-y-4 text-sm">
        <p style={{ color: "var(--color-ink-secondary)" }}>
          These are your own operations, saved on this device, for shops you are
          not currently viewing. They are sent only while the server confirms
          you are a member of that shop. Nothing here is deleted.
        </p>

        {items.length === 0 ? (
          <p>Nothing is held in other shops.</p>
        ) : (
          <ul className="space-y-3">
            {items.map((q) => {
              const busy = busyShopId !== null;
              return (
                <li
                  key={q.shopId}
                  className="rounded-lg border p-3 space-y-2"
                  style={{ borderColor: "var(--color-border, #e5e7eb)" }}
                >
                  <div className="font-semibold">{shopName(q.shopId)}</div>
                  <div style={{ color: "var(--color-ink-secondary)" }}>
                    {q.pending} pending · {q.failed} failed
                  </div>
                  {q.firstError && (
                    <div style={{ color: "var(--color-danger)" }}>
                      {q.firstError}
                    </div>
                  )}
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => onExport(q.shopId)}
                    >
                      Export my entries
                    </button>
                    {q.failed > 0 && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => onRetry(q.shopId)}
                      >
                        Retry (needs current membership)
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
