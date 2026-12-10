/**
 * Offline views must not show ANOTHER USER's unsynced work as if it were shared shop data.
 *
 * The local tables keep every user's retained rows on a device (sign-out never deletes unsynced
 * work). A staff member who signs in after the owner, on the same device and offline, reads those
 * tables as a fallback, so rows the owner created offline and has not synced yet would show up in
 * the staff member's lists.
 *
 * What can be told apart, and what cannot (checked against the schema, see lib/db/schema.ts):
 *   PROVABLE (hidden here):
 *     sales               a row with `synced === false` (never confirmed by the server) whose
 *                         `user_id` (its creator) is someone else;
 *     inventory_movements the id of the movement a retained (pending / failed / quarantined) queue
 *                         entry CREATES (RECORD_*_MOVEMENT payload), when that entry belongs to
 *                         someone else. The queue entry's owner is authoritative.
 *   NOT PROVABLE (deliberately left alone, never guessed):
 *     products, product_variants, customers, inventory_levels: one row is both the shared,
 *     synchronized shop record AND carries the optimistic local effect of a user's pending write
 *     (stock deducted by an unsynced sale, an offline price edit). The row has no creator or
 *     synced field, so the two cannot be separated, and hiding the row would hide a real shared
 *     record. The cross-user stock projection (getPendingDeductions / seedVariants) is also what
 *     stops an offline overselling. Changing either is a business decision, not a filter.
 *
 * Nothing here deletes, claims, retries or syncs anything: it only decides what a view shows.
 * Another user's queue entries keep their owner (lib/sync/queue.ts enforces that).
 */
import { getDb } from "./client";
import { isRetained } from "./retention";
import { collectQueueDependencies } from "@/lib/sync/queueDependencies";
import { getDisplayOwnerId } from "@/lib/sync/ownership";

/**
 * A sale row that is another user's unsynced work. `me` null (nobody identified) hides every
 * unsynced sale: unattributable work is never shown to a session that cannot be tied to it.
 */
export function isOtherUsersUnsyncedSale(
  sale: { synced?: boolean; user_id?: string | null },
  me: string | null,
): boolean {
  return sale.synced === false && sale.user_id !== me;
}

/** Ids of the inventory movements that OTHER users' retained queue entries create. */
export async function otherUsersPendingMovementIds(
  me: string | null = getDisplayOwnerId(),
): Promise<Set<string>> {
  const queue = (await getDb().sync_queue.toArray()).filter(isRetained);
  const theirs = collectQueueDependencies(
    queue.filter((e) => e.user_id !== me),
  );
  const mine = collectQueueDependencies(queue.filter((e) => e.user_id === me));
  const hidden = new Set<string>();
  for (const id of theirs.inventory_movements) {
    if (!mine.inventory_movements.has(id)) hidden.add(id);
  }
  return hidden;
}

/** Drop the movements another user created offline and has not synced; keep everything else. */
export async function withoutOtherUsersPendingMovements<
  T extends { id: string; performed_by?: string | null },
>(rows: readonly T[], me: string | null = getDisplayOwnerId()): Promise<T[]> {
  if (rows.length === 0) return [];
  const hidden = await otherUsersPendingMovementIds(me);
  if (hidden.size === 0) return [...rows];
  return rows.filter((r) => !(hidden.has(r.id) && r.performed_by !== me));
}
