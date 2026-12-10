"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  RecoveryError,
  SyncNotAuthorizedError,
  approveRecovery,
  dismissFailedRecovery,
  exportQuarantinedEntries,
  notifyQueueChanged,
  type RecoveryConfirmation,
} from "@/lib/sync/queue";
import type { HeldOperation } from "@/lib/sync/recoverySummary";

/** Plain-language text for every way an approval can be refused. */
export function recoveryErrorMessage(err: unknown): string {
  if (err instanceof SyncNotAuthorizedError) return err.message;
  if (err instanceof RecoveryError) {
    switch (err.code) {
      case "terminal_conflict":
        return "The server already has this operation from a different user or shop. It cannot be recovered again.";
      case "terminal_mismatch":
        // the server's own wording (kept in the message); never the "different user or shop" text
        return err.message;
      case "dependency":
        return "This operation depends on work that has not been applied yet. See the list in the review.";
      case "verification_failed":
        return "Could not check the server. Connect to the internet and try again.";
      default:
        return err.message;
    }
  }
  return "Something went wrong. Nothing was changed.";
}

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

export type ApproveOutcome =
  | { ok: true }
  | { ok: false; busy?: boolean; error?: unknown };

/**
 * Actions of the "Held operations" screen. One action runs at a time: a
 * second click while one is in flight is ignored (a LOCAL convenience only;
 * duplicate protection that matters is enforced in lib/sync and the server).
 */
export function useRecoveryActions(shopId: string | null) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const inFlight = useRef(false);

  async function run<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T | "busy"> {
    if (!shopId || inFlight.current) return "busy";
    inFlight.current = true;
    setBusyKey(key);
    try {
      return await fn();
    } finally {
      inFlight.current = false;
      setBusyKey(null);
    }
  }

  const approve = async (
    op: HeldOperation,
    confirmation: RecoveryConfirmation,
  ): Promise<ApproveOutcome> => {
    const result = await run(op.entry.id, async (): Promise<ApproveOutcome> => {
      try {
        await approveRecovery(shopId as string, op.entry.id, confirmation);
        toast.success(
          "Recovery started. It is sent under your name and the original stays held until the server accepts it.",
        );
        notifyQueueChanged(shopId as string);
        return { ok: true };
      } catch (error) {
        toast.error(recoveryErrorMessage(error));
        return { ok: false, error };
      }
    });
    return result === "busy" ? { ok: false, busy: true } : result;
  };

  const dismiss = async (op: HeldOperation): Promise<void> => {
    const key = op.recoveryEntry?.id;
    if (!key) return;
    await run(`dismiss:${key}`, async () => {
      try {
        await dismissFailedRecovery(shopId as string, key);
        toast.success("Removed the failed recovery attempt.");
      } catch (error) {
        toast.error(recoveryErrorMessage(error));
      }
    });
  };

  const exportAll = async (): Promise<void> => {
    await run("export", async () => {
      try {
        const data = await exportQuarantinedEntries(shopId as string);
        downloadJson(
          `held-operations-${shopId}-${data.exported_at.slice(0, 10)}.json`,
          data,
        );
        const inProgress = data.entries.filter((e) => e.warning).length;
        toast.success(
          `Exported ${data.entries.length} held operation${data.entries.length === 1 ? "" : "s"}. Nothing was synced or deleted.` +
            (inProgress > 0
              ? ` ${inProgress} ${inProgress === 1 ? "has" : "have"} a recovery in progress: do not replay ${inProgress === 1 ? "it" : "them"} by hand.`
              : ""),
        );
      } catch (error) {
        toast.error(recoveryErrorMessage(error));
      }
    });
  };

  return { busyKey, approve, dismiss, exportAll };
}
