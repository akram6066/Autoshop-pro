/**
 * Is a queue entry quarantined? Pure; no imports beyond types.
 *
 * An entry is quarantined if it carries ANY quarantine marker, not only
 * status "quarantined". Every code path that quarantines an entry writes the
 * markers below, and no code path ever removes them:
 *
 *   status            "quarantined"
 *   quarantine_reason set by the V10 upgrade and by enqueue (owner unknown)
 *   quarantined_from  set by the V10 upgrade and by enqueue (owner unknown)
 *   legacy_actor_id   key set (even to null) by the V10 upgrade
 *
 * Checking all of them means editing only `status` and/or `user_id` in
 * IndexedDB cannot make a quarantined entry syncable, retryable, countable,
 * discardable or deletable. Owned entries never carry any marker.
 *
 * LIMIT (client-side data alone cannot do better): if someone with access
 * to this device's IndexedDB removes EVERY marker, the entry is
 * indistinguishable from a normal entry of the user it now names. The server
 * then treats it as a request from the signed-in user — see ownership.ts.
 */
import type { SyncCommand } from "@/types/app";

export function isQuarantinedEntry(
  e: Pick<SyncCommand, "status"> &
    Partial<
      Pick<
        SyncCommand,
        "quarantine_reason" | "quarantined_from" | "legacy_actor_id"
      >
    >,
): boolean {
  return (
    e.status === "quarantined" ||
    e.quarantine_reason != null ||
    e.quarantined_from != null ||
    Object.prototype.hasOwnProperty.call(e, "legacy_actor_id")
  );
}
