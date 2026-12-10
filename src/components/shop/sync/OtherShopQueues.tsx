"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useOtherShopQueues } from "@/hooks/useOtherShopQueues";
import {
  SyncNotAuthorizedError,
  exportOwnEntries,
  retryOtherShop,
} from "@/lib/sync/queue";
import { useAuthStore, selectShops } from "@/stores/authStore";
import { OtherShopQueuesModal } from "./OtherShopQueuesModal";

function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Sync-badge entry point for work held in other shops. Renders nothing when
 * there is none. The cached shop list only provides a NAME; every action is
 * authorized in lib/sync (server-verified identity / membership).
 */
export function OtherShopQueues({
  activeShopId,
}: {
  activeShopId: string | null;
}) {
  const items = useOtherShopQueues(activeShopId);
  const shops = useAuthStore(selectShops);
  const [open, setOpen] = useState(false);
  const [busyShopId, setBusyShopId] = useState<string | null>(null);

  if (items.length === 0) return null;
  const total = items.reduce((n, q) => n + q.pending + q.failed, 0);
  const failed = items.reduce((n, q) => n + q.failed, 0);
  const shopName = (id: string) =>
    shops.find((s) => s.id === id)?.name ?? `Another shop (${id.slice(0, 8)})`;

  const run = async (shopId: string, action: () => Promise<void>) => {
    setBusyShopId(shopId);
    try {
      await action();
    } catch (err) {
      toast.error(
        err instanceof SyncNotAuthorizedError
          ? err.message
          : "Something went wrong. Your operations are still saved on this device.",
      );
    } finally {
      setBusyShopId(null);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`${total} operations held in other shops`}
        title="Operations you saved for a shop you are not viewing. Click to review or export them."
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border transition-colors flex-shrink-0"
        style={{
          background:
            failed > 0 ? "rgba(239, 68, 68, 0.12)" : "rgba(59, 130, 246, 0.12)",
          borderColor:
            failed > 0 ? "rgba(239, 68, 68, 0.35)" : "rgba(59, 130, 246, 0.35)",
          color: failed > 0 ? "var(--color-danger)" : "var(--color-brand-400)",
        }}
      >
        {total} in other shops
      </button>
      {open && (
        <OtherShopQueuesModal
          items={items}
          shopName={shopName}
          busyShopId={busyShopId}
          onExport={(shopId) =>
            run(shopId, async () => {
              const data = await exportOwnEntries(shopId);
              downloadJson(
                `my-queued-operations-${shopId.slice(0, 8)}.json`,
                data,
              );
              toast.success("Exported. Nothing was changed or removed.");
            })
          }
          onRetry={(shopId) =>
            run(shopId, async () => {
              await retryOtherShop(shopId);
              toast.info(
                "Retrying. The server decides whether they go through.",
              );
            })
          }
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
