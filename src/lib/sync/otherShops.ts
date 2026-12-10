/**
 * Actions for work held in OTHER shops than the active one (see
 * getOtherShopQueues / flushOtherOwnQueues in ownEntries.ts). Everything here
 * concerns the signed-in user's OWN entries only.
 *
 *   exportOwnEntries(shopId)  read-only JSON of the user's own pending and
 *                             failed entries for a shop. The identity comes
 *                             from the Auth server (getUser), never from data
 *                             stored on the device, so a forged local session
 *                             cannot export someone else's queue. Needs no
 *                             membership: it only reads the user's own data.
 *   retryOtherShop(shopId)    reset the user's failed entries to pending and
 *                             flush them, but ONLY after the server confirms
 *                             the user is a member of that shop right now (the
 *                             user's own shop_members row, read with their own
 *                             token). A removed member is refused and nothing
 *                             changes. /api/sync and the RPCs check membership
 *                             again on the actual send.
 *
 * There is deliberately no discard here: failed entries of a shop the user can
 * no longer use are kept, never deleted by this screen.
 */
import { getDb } from "@/lib/db/instance";
import {
  SyncNotAuthorizedError,
  getServerVerifiedUserId,
  verifyShopRole,
} from "@/lib/sync/ownership";
import { flushQueue } from "@/lib/sync/flush";
import { retryFailed } from "@/lib/sync/ownEntries";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isRecoveryEntry } from "@/lib/sync/recoveryProtocol";
import { stripInternalMeta } from "@/lib/sync/syncProtocol";
import type { SyncCommandType } from "@/types/app";

export interface OwnEntriesExport {
  exported_at: string;
  shop_id: string;
  exported_by: string;
  note: string;
  entries: Array<{
    id: string;
    command: SyncCommandType;
    status: "pending" | "failed";
    created_at: string;
    attempts: number;
    error: string | null;
    payload: Record<string, unknown>;
  }>;
}

export async function exportOwnEntries(
  shopId: string,
): Promise<OwnEntriesExport> {
  const userId = await getServerVerifiedUserId();
  if (!userId) {
    throw new SyncNotAuthorizedError(
      "Connect to the internet and sign in to export your queued operations.",
    );
  }
  const all = await getDb()
    .sync_queue.where("shop_id")
    .equals(shopId)
    .sortBy("created_at");
  const own = all.filter(
    (e) =>
      e.user_id === userId &&
      !isQuarantinedEntry(e) &&
      !isRecoveryEntry(e) &&
      (e.status === "pending" || e.status === "failed"),
  );
  return {
    exported_at: new Date().toISOString(),
    shop_id: shopId,
    exported_by: userId,
    note: "Your own operations that have not been synced for this shop. Read-only copy: nothing was changed, sent or removed.",
    entries: own.map((e) => ({
      id: e.id,
      command: e.command,
      status: e.status as "pending" | "failed",
      created_at: e.created_at,
      attempts: e.attempts,
      error: e.error ?? null,
      payload: stripInternalMeta(e.payload),
    })),
  };
}

export async function retryOtherShop(shopId: string): Promise<void> {
  const verified = await verifyShopRole(shopId);
  if (!verified) {
    throw new SyncNotAuthorizedError(
      "Retry is only available while the server confirms you are a member of this shop. Your operations are kept on this device. Connect to the internet, or ask a shop owner to add you back.",
    );
  }
  await retryFailed(shopId);
  if (typeof navigator === "undefined" || navigator.onLine) {
    await flushQueue(shopId);
  }
}
