/**
 * Owner-only, read-only JSON export of quarantined queue entries.
 * Re-exported from lib/sync/queue.ts.
 */
import { getDb } from "@/lib/db/instance";
import type { RecoveryState, SyncCommandType } from "@/types/app";
import { SyncNotAuthorizedError, verifyShopRole } from "@/lib/sync/ownership";
import { stripInternalMeta } from "@/lib/sync/syncProtocol";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isRecoveryEntry } from "@/lib/sync/recoveryProtocol";

/** Shown on an entry whose recovery is queued or being sent. */
export const IN_PROGRESS_EXPORT_WARNING =
  "A recovery of this operation is in progress, so it may already be processing or applied. Do NOT replay it manually: it could be recorded twice. Wait for the recovery to finish (it then drops out of this export) or fail (the reason is shown here).";

export interface QuarantineExport {
  exported_at: string;
  shop_id: string;
  exported_by: string;
  note: string;
  /**
   * Held entries whose owner-reviewed recovery was ACCEPTED by the server
   * (the original says completed, or its recovery attempt is already synced).
   * They were applied, so they are not listed: re-entering them by hand would
   * record them twice.
   */
  recovered_excluded: number;
  entries: Array<{
    id: string;
    command: SyncCommandType;
    created_at: string;
    quarantine_reason?: string;
    quarantined_from?: string;
    legacy_actor_id?: string | null;
    /** "held" = never approved; otherwise where its recovery stands. */
    recovery_state: "held" | RecoveryState;
    /** Present while a recovery is in progress: do not replay it by hand. */
    warning?: string;
    /** Why a recovery is blocked, interrupted or final (entries with a recovery only). */
    recovery?: {
      approved_by: string;
      approved_at: string;
      approvals: number;
      error?: string;
      code?: string;
    };
    /** The recovery attempt itself, while one exists. */
    recovery_entry?: {
      id: string;
      status: string;
      attempts: number;
      error: string | null;
      failure_code?: string;
    };
    payload: Record<string, unknown>;
  }>;
}

/**
 * Build an export of quarantined entries for one shop. Requires a
 * server-verified owner of that shop. Read-only: entries are not modified,
 * released or synced.
 */
export async function exportQuarantinedEntries(
  shopId: string,
): Promise<QuarantineExport> {
  const verified = await verifyShopRole(shopId);
  if (!verified || verified.role !== "owner") {
    throw new SyncNotAuthorizedError(
      "Only a verified shop owner can export held operations. Connect to the internet and try again.",
    );
  }
  const all = await getDb()
    .sync_queue.where("shop_id")
    .equals(shopId)
    .sortBy("created_at");
  const byId = new Map(all.map((e) => [e.id, e]));
  // Any quarantine marker counts, so an entry whose status was edited in
  // IndexedDB is still listed for the owner's review.
  const held = all.filter(isQuarantinedEntry);
  // A held entry whose recovery the server ACCEPTED has been applied. That is
  // proven by the original (recovered_at / completed) OR by its recovery
  // attempt being SYNCED, even if a crash left the original saying
  // in_progress. Read-only: nothing is repaired or retried here.
  const isRecovered = (e: (typeof held)[number]) => {
    if (e.recovered_at != null || e.recovery?.state === "completed") {
      return true;
    }
    const r = e.recovery?.entry_id ? byId.get(e.recovery.entry_id) : undefined;
    return (
      r !== undefined &&
      isRecoveryEntry(r) &&
      r.recovered_from === e.id &&
      r.status === "synced"
    );
  };
  const open = held.filter((e) => !isRecovered(e));
  return {
    exported_at: new Date().toISOString(),
    shop_id: shopId,
    exported_by: verified.userId,
    note: "Held offline operations whose creator could not be verified. Not synced. Review manually. Operations an owner already recovered are not listed (they were applied); entries with a recovery show where it stands and why. Entries with a warning have a recovery in progress: do not replay them by hand.",
    recovered_excluded: held.length - open.length,
    entries: open
      .filter((e) => e.shop_id === shopId)
      .map((e) => {
        const r = e.recovery?.entry_id
          ? byId.get(e.recovery.entry_id)
          : undefined;
        return {
          id: e.id,
          command: e.command,
          created_at: e.created_at,
          quarantine_reason: e.quarantine_reason,
          quarantined_from: e.quarantined_from,
          legacy_actor_id: e.legacy_actor_id ?? null,
          recovery_state: e.recovery?.state ?? ("held" as const),
          ...(e.recovery?.state === "in_progress"
            ? { warning: IN_PROGRESS_EXPORT_WARNING }
            : {}),
          ...(e.recovery
            ? {
                recovery: {
                  approved_by: e.recovery.approved_by,
                  approved_at: e.recovery.approved_at,
                  approvals: e.recovery.approvals,
                  ...(e.recovery.error ? { error: e.recovery.error } : {}),
                  ...(e.recovery.code ? { code: e.recovery.code } : {}),
                },
              }
            : {}),
          ...(r
            ? {
                recovery_entry: {
                  id: r.id,
                  status: r.status,
                  attempts: r.attempts,
                  error: r.error,
                  ...(r.recovery_failure_code
                    ? { failure_code: r.recovery_failure_code }
                    : {}),
                },
              }
            : {}),
          payload: stripInternalMeta(e.payload),
        };
      }),
  };
}
