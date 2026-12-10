"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  retryFailed,
  retryFailedCommand,
  discardFailedCommand,
  clearFailed,
  flushQueue,
  getQueueCounts,
  exportQuarantinedEntries,
  MovementDiscardBlockedError,
  SyncNotAuthorizedError,
} from "@/lib/sync/queue";

export type DiscardRequest = { kind: "one"; id: string } | { kind: "all" };

/** Save `data` as a pretty-printed JSON file in the browser. */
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
 * Sync badge actions: retry (own entries), owner-only discard behind a
 * confirmation, and owner-only export of held entries. Authorization is
 * enforced in lib/sync (server-verified), not here.
 */
export function useSyncBadgeActions({
  shopId,
  isOnline,
  closePanel,
}: {
  shopId: string | null;
  isOnline: boolean;
  closePanel: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [discardRequest, setDiscardRequest] = useState<DiscardRequest | null>(
    null,
  );

  const handleRetryOne = async (commandId: string) => {
    if (!shopId || busyId) return;
    setBusyId(commandId);
    try {
      await retryFailedCommand(shopId, commandId);
      const current = await getQueueCounts(shopId);
      if (current.failed === 0 && current.pending === 0) {
        toast.success("Synced successfully!");
        closePanel();
      } else if (!isOnline) {
        toast.info("Queued for retry when connection returns.");
      } else if (current.failed > 0) {
        toast.error(current.firstError || "Operation still failed to sync.");
      }
    } catch (err) {
      console.error("Retry failed:", err);
      toast.error("Retry failed. Check your connection.");
    } finally {
      setBusyId(null);
    }
  };

  // Discard is owner-only and always goes through the confirmation modal.
  const handleDiscardOne = async (commandId: string) => {
    if (!shopId || busyId) return;
    setBusyId(commandId);
    try {
      const { discarded, reconciled } = await discardFailedCommand(
        shopId,
        commandId,
      );
      if (reconciled) {
        toast.success(
          "The server had already recorded this change. It is now marked as synced and no stock was reversed.",
        );
      } else if (discarded) {
        toast.success("Discarded failed operation and restored local stock.");
      }
    } catch (err) {
      console.error("Discard failed:", err);
      toast.error(
        err instanceof SyncNotAuthorizedError ||
          err instanceof MovementDiscardBlockedError
          ? err.message
          : "Could not discard failed operation.",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryAll = async () => {
    if (!shopId || busyId) return;
    setBusyId("all");
    toast.info("Retrying failed sync operations...");
    try {
      await retryFailed(shopId);
      if (isOnline) {
        await flushQueue(shopId);
      }
      const current = await getQueueCounts(shopId);
      if (current.failed > 0) {
        toast.error(
          `Sync failed: ${current.firstError || "Check error details."}`,
        );
      } else if (current.pending === 0) {
        toast.success("Synced successfully!");
        closePanel();
      } else {
        toast.info("Queued for retry when online.");
      }
    } catch (err) {
      console.error("Retry all failed:", err);
      toast.error("Retry failed. Check your connection.");
    } finally {
      setBusyId(null);
    }
  };

  const handleDiscardAll = async () => {
    if (!shopId || busyId) return;
    setBusyId("all");
    try {
      const summary = await clearFailed(shopId);
      if (summary.blocked.length > 0) {
        toast.error(
          `${summary.blocked.length} stock change${summary.blocked.length === 1 ? " was" : "s were"} NOT discarded: ${summary.blocked[0].reason}`,
        );
      } else if (summary.reconciled > 0) {
        toast.success(
          `Discarded failed operations. ${summary.reconciled} change${summary.reconciled === 1 ? " was" : "s were"} already recorded on the server and kept (no stock reversed).`,
        );
        closePanel();
      } else {
        toast.success("Discarded failed operations and restored local stock.");
        closePanel();
      }
    } catch (err) {
      console.error("Discard all failed:", err);
      toast.error(
        err instanceof SyncNotAuthorizedError
          ? err.message
          : "Could not discard failed operations.",
      );
    } finally {
      setBusyId(null);
    }
  };

  const confirmDiscard = async () => {
    const request = discardRequest;
    setDiscardRequest(null);
    if (!request) return;
    if (request.kind === "one") await handleDiscardOne(request.id);
    else await handleDiscardAll();
  };

  const handleExportQuarantined = async () => {
    if (!shopId || busyId) return;
    setBusyId("export");
    try {
      const data = await exportQuarantinedEntries(shopId);
      downloadJson(
        `held-operations-${shopId}-${data.exported_at.slice(0, 10)}.json`,
        data,
      );
      toast.success(
        `Exported ${data.entries.length} held operation${data.entries.length === 1 ? "" : "s"}. Nothing was synced or deleted.`,
      );
    } catch (err) {
      toast.error(
        err instanceof SyncNotAuthorizedError
          ? err.message
          : "Could not export held operations.",
      );
    } finally {
      setBusyId(null);
    }
  };

  return {
    busyId,
    discardRequest,
    requestDiscard: setDiscardRequest,
    cancelDiscard: () => setDiscardRequest(null),
    confirmDiscard,
    handleRetryOne,
    handleRetryAll,
    handleExportQuarantined,
  };
}
