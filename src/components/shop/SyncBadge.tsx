"use client";

import { useState, useEffect, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSyncQueue } from "@/hooks/useSyncQueue";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { getLocalInventoryLevels, getLocalProducts } from "@/lib/db/instance";
import { useAuthStore, selectIsOwner } from "@/stores/authStore";
import { toast } from "sonner";
import { useSyncBadgeActions } from "./sync/useSyncBadgeActions";
import { DiscardConfirmModal, FailedSyncPanel } from "./sync/FailedSyncPanel";
import { HeldOperations } from "./sync/HeldOperations";
import { OtherShopQueues } from "./sync/OtherShopQueues";

export function SyncBadge({ shopId }: { shopId: string | null }) {
  const queryClient = useQueryClient();
  const { pending, failed, firstError, failedItems, quarantined } =
    useSyncQueue(shopId);
  const { isOnline } = useOnlineStatus();
  // Cached role controls what is SHOWN; discard/export are re-verified
  // against the server in lib/sync before anything happens.
  const isOwner = useAuthStore(selectIsOwner);
  const [panelOpen, setPanelOpen] = useState(false);
  const [heldOpen, setHeldOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const actions = useSyncBadgeActions({
    shopId,
    isOnline,
    closePanel: () => setPanelOpen(false),
  });
  const { busyId } = actions;

  // Reconcile React Query caches whenever sync completes or failed entries are rolled back
  useEffect(() => {
    if (!shopId || typeof window === "undefined") return;

    const handleReconciled = (e: Event) => {
      const detail = (e as CustomEvent<{ shopId?: string }>).detail;
      if (detail?.shopId && detail.shopId !== shopId) return;
      queryClient.invalidateQueries({ queryKey: ["products", shopId] });
      // Variants: refetch even when no screen is showing them right now, so the
      // server's rows (which seed the local cache) replace any local size whose
      // price the server decided differently (legacy CREATE_VARIANTS replay).
      queryClient.invalidateQueries({
        queryKey: ["variants", "shop", shopId],
        refetchType: "all",
      });
      queryClient.invalidateQueries({
        queryKey: ["variants", "product"],
        refetchType: "all",
      });
      queryClient.invalidateQueries({ queryKey: ["inventory-levels", shopId] });
      queryClient.invalidateQueries({ queryKey: ["inventory-movements"] });
      queryClient.invalidateQueries({ queryKey: ["product-timeline"] });
      queryClient.invalidateQueries({ queryKey: ["sales", shopId] });
    };

    const handleCleared = (e: Event) => {
      const detail = (e as CustomEvent<{ shopId?: string }>).detail;
      if (detail?.shopId && detail.shopId !== shopId) return;
      // Reflect rolled-back local quantities immediately (works offline and online)
      getLocalInventoryLevels(shopId)
        .then((rows) => {
          queryClient.setQueryData(["inventory-levels", shopId], rows);
        })
        .catch(() => {});
      getLocalProducts(shopId)
        .then((prods) => {
          queryClient.setQueryData(["products", shopId], prods);
        })
        .catch(() => {});
      if (navigator.onLine) {
        handleReconciled(e);
      }
    };

    window.addEventListener("autoshop_sync_reconciled", handleReconciled);
    window.addEventListener("autoshop_sync_cleared", handleCleared);
    return () => {
      window.removeEventListener("autoshop_sync_reconciled", handleReconciled);
      window.removeEventListener("autoshop_sync_cleared", handleCleared);
    };
  }, [shopId, queryClient]);

  // Close popover on outside click
  useEffect(() => {
    if (!panelOpen) return;
    function handleOutside(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setPanelOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [panelOpen]);

  const [isForcedOffline, setIsForcedOffline] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("force_offline") === "true";
    }
    return false;
  });

  const toggleForceOffline = () => {
    const newState = !isForcedOffline;
    setIsForcedOffline(newState);
    if (newState) {
      localStorage.setItem("force_offline", "true");
      toast.info("Offline mode FORCED.");
    } else {
      localStorage.removeItem("force_offline");
      toast.info("Offline mode disabled. Reconnecting...");
    }
    window.dispatchEvent(new Event("force_offline_toggled"));
  };

  // Owners only: held (quarantined) entries are never synced automatically.
  // The owner reviews them one by one in the Held operations screen (recover
  // under their own name, or export). The cached role only decides whether
  // this entry point is shown; every action is verified server-side.
  const heldNotice =
    isOwner && shopId && quarantined > 0 ? (
      <>
        <button
          type="button"
          onClick={() => setHeldOpen(true)}
          disabled={busyId !== null}
          aria-label={`Review ${quarantined} held offline ${quarantined === 1 ? "operation" : "operations"}`}
          title={`${quarantined} offline ${quarantined === 1 ? "operation is" : "operations are"} held because the creator could not be verified. They stay on this device and are never synced automatically. Click to review, recover or export them.`}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border transition-colors disabled:opacity-50 flex-shrink-0"
          style={{
            background: "rgba(245, 158, 11, 0.12)",
            borderColor: "rgba(245, 158, 11, 0.35)",
            color: "var(--color-warning)",
          }}
        >
          {quarantined} held · Review
        </button>
        {heldOpen && (
          <HeldOperations shopId={shopId} onClose={() => setHeldOpen(false)} />
        )}
      </>
    ) : null;

  // The user's own work saved for OTHER shops (e.g. one they were removed
  // from): shown to everyone, own entries only. Read-only plus export; retry
  // is refused unless the server confirms current membership.
  const otherShops = <OtherShopQueues activeShopId={shopId} />;

  const withHeldNotice = (node: ReactNode) => (
    <span className="inline-flex items-center gap-2">
      {otherShops}
      {heldNotice}
      {node}
    </span>
  );

  if (failed > 0) {
    return withHeldNotice(
      <div className="relative flex-shrink-0" ref={containerRef}>
        <button
          type="button"
          onClick={() => setPanelOpen((o) => !o)}
          aria-expanded={panelOpen}
          aria-label={`${failed} failed sync ${failed === 1 ? "operation" : "operations"}`}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold transition-colors cursor-pointer border"
          style={{
            background: "rgba(239, 68, 68, 0.12)",
            borderColor: "rgba(239, 68, 68, 0.35)",
            color: "var(--color-danger)",
          }}
          title={`${failed} failed to sync. ${firstError ? "Error: " + firstError : "Click to inspect."}`}
        >
          <span
            className="w-2 h-2 rounded-full animate-pulse-soft"
            style={{ background: "var(--color-danger)" }}
          />
          <span>{failed} failed</span>
        </button>

        {panelOpen && (
          <FailedSyncPanel
            failed={failed}
            failedItems={failedItems}
            isOwner={isOwner}
            busyId={busyId}
            onRetryAll={actions.handleRetryAll}
            onRetryOne={actions.handleRetryOne}
            onRequestDiscard={actions.requestDiscard}
          />
        )}

        {actions.discardRequest !== null && (
          <DiscardConfirmModal
            request={actions.discardRequest}
            failed={failed}
            busy={busyId !== null}
            checksServer={failedItems.some(
              (i) =>
                i.movement?.outcomeUnknown &&
                (actions.discardRequest?.kind === "all" ||
                  (actions.discardRequest?.kind === "one" &&
                    actions.discardRequest.id === i.id)),
            )}
            onCancel={actions.cancelDiscard}
            onConfirm={actions.confirmDiscard}
          />
        )}
      </div>,
    );
  }

  if (!isOnline || isForcedOffline)
    return withHeldNotice(
      <span
        onClick={toggleForceOffline}
        className="w-2.5 h-2.5 rounded-full flex-shrink-0 cursor-pointer"
        style={{
          background: isForcedOffline
            ? "var(--color-danger)"
            : "var(--color-warning)",
        }}
        title={
          isForcedOffline
            ? "Forced Offline (Click to enable online)"
            : "Offline (saved locally) - Click to toggle Force Offline"
        }
      />,
    );

  if (pending > 0)
    return withHeldNotice(
      <span
        className="w-2.5 h-2.5 rounded-full flex-shrink-0 animate-pulse-soft"
        style={{ background: "var(--color-brand-400)" }}
        title="Syncing..."
      />,
    );

  return withHeldNotice(
    <span
      onClick={toggleForceOffline}
      className="w-2.5 h-2.5 rounded-full flex-shrink-0 cursor-pointer"
      style={{ background: "var(--color-success)" }}
      title="Synced with server. Click to FORCE Offline mode."
    />,
  );
}
