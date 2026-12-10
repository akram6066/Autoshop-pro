import { countOwnUnsynced, flushAllOwnQueues } from "@/lib/sync/queue";

export interface SignOutReadiness {
  /** Whether the device was online when sign-out was requested. */
  online: boolean;
  /** The user's pending + failed operations still on this device. */
  remaining: number;
}

/**
 * Step 1 of a safe sign-out: when online, try to sync the user's pending
 * operations for every shop; then report what is still unsynced so the caller
 * can warn before proceeding. Never deletes anything — sign-out itself keeps
 * all unsynced work (clearLocalDataPreservingQueue).
 */
export async function prepareSignOut(
  isOnline: boolean = typeof navigator === "undefined"
    ? false
    : navigator.onLine,
): Promise<SignOutReadiness> {
  if (isOnline) {
    try {
      await flushAllOwnQueues();
    } catch (err) {
      console.warn("[safeSignOut] pre-sign-out sync failed:", err);
    }
  }
  const remaining = await countOwnUnsynced();
  return { online: isOnline, remaining };
}

/** Warning text shown before signing out with unsynced work. */
export function unsyncedWarning({
  online,
  remaining,
}: SignOutReadiness): string {
  const ops = `${remaining} ${remaining === 1 ? "operation has" : "operations have"}`;
  return online
    ? `${ops} not synced yet. They will stay on this device and sync the next time you sign in here.`
    : `You are offline. ${ops} not synced yet. They will stay on this device and sync the next time you sign in here while online.`;
}
