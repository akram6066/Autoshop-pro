"use client";

import { useState, useEffect } from "react";
import { liveQuery } from "dexie";
import { getDb } from "@/lib/db/instance";
import { getDisplayOwnerId } from "@/lib/sync/ownership";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isRecoveryEntry } from "@/lib/sync/recoveryProtocol";
import { useAuthStore, selectIsOwner } from "@/stores/authStore";
import type { SyncCommandType } from "@/types/app";
import {
  describeFailedMovement,
  type FailedMovementInfo,
} from "@/lib/sync/failedMovementInfo";

export interface FailedSyncItem {
  id: string;
  command: SyncCommandType;
  error: string | null;
  attempts: number;
  created_at: string;
  /** Created by the current user (only they may retry it). */
  isOwn: boolean;
  /** What a failed inventory movement was (set only for those entries). */
  movement?: FailedMovementInfo;
}

export interface QueueCounts {
  pending: number;
  failed: number;
  total: number;
  firstError?: string;
  failedItems: FailedSyncItem[];
  /** Held entries with no verified owner. Shown to shop owners only. */
  quarantined: number;
}

const EMPTY: QueueCounts = {
  pending: 0,
  failed: 0,
  total: 0,
  failedItems: [],
  quarantined: 0,
};

/**
 * Reactively tracks the sync queue counts and failed entries using Dexie liveQuery.
 *
 * liveQuery() creates an observable that re-runs whenever any of the
 * IndexedDB records it touches change — no polling required.
 */
/**
 * Visibility rules (UI only; actions are re-authorized in lib/sync/queue.ts):
 *   * everyone sees only their OWN pending and failed entries;
 *   * a shop owner (cached role) additionally reviews the shop's failed
 *     entries from other members, and sees the quarantined count;
 *   * other users' pending entries are never shown.
 */
export function useSyncQueue(shopId: string | null): QueueCounts {
  const [counts, setCounts] = useState<QueueCounts>(EMPTY);
  // Re-run when the signed-in identity or role changes.
  const identityKey = useAuthStore((s) => s.user?.id ?? s.userId ?? null);
  const isOwner = useAuthStore(selectIsOwner);

  useEffect(() => {
    const subscription = liveQuery(async () => {
      if (!shopId) return EMPTY;
      const me = getDisplayOwnerId();
      const db = getDb();
      const [rawPending, rawFailed, quarantined] = await Promise.all([
        db.sync_queue
          .where("[shop_id+status]")
          .equals([shopId, "pending"])
          .toArray(),
        db.sync_queue
          .where("[shop_id+status]")
          .equals([shopId, "failed"])
          .sortBy("created_at"),
        // Held = any quarantine marker, even if status was edited. An entry
        // whose owner-reviewed recovery was ACCEPTED is no longer held.
        isOwner
          ? db.sync_queue
              .where("shop_id")
              .equals(shopId)
              .filter((e) => isQuarantinedEntry(e) && e.recovered_at == null)
              .count()
          : Promise.resolve(0),
      ]);
      const pending = me
        ? rawPending.filter(
            (item) => item.user_id === me && !isQuarantinedEntry(item),
          ).length
        : 0;
      const failedItems: FailedSyncItem[] = await Promise.all(
        rawFailed
          .filter((item) => !isQuarantinedEntry(item))
          // A FAILED recovery attempt is not a normal failure: it cannot be
          // retried or discarded here. It is shown (with its reason) only in
          // Held operations, through the original entry it belongs to.
          .filter((item) => !isRecoveryEntry(item))
          .filter((item) => (me !== null && item.user_id === me) || isOwner)
          .map(async (item): Promise<FailedSyncItem> => {
            const base: FailedSyncItem = {
              id: item.id,
              command: item.command,
              error: item.error,
              attempts: item.attempts,
              created_at: item.created_at,
              isOwn: me !== null && item.user_id === me,
            };
            if (item.command !== "RECORD_INVENTORY_MOVEMENT") return base;
            // Name the item so staff can recognise the unresolved stock change.
            const m = (item.payload as Record<string, unknown> | undefined)
              ?.movement as Record<string, unknown> | undefined;
            const product =
              typeof m?.product_id === "string"
                ? await db.products.get(m.product_id)
                : undefined;
            const size =
              typeof m?.variant_id === "string" && m.variant_id
                ? await db.product_variants.get(m.variant_id)
                : undefined;
            const movement = describeFailedMovement(item, {
              productName: product?.name ?? null,
              size: size?.size ?? null,
            });
            return movement ? { ...base, movement } : base;
          }),
      );
      const failed = failedItems.length;
      const firstError =
        failed > 0 ? (failedItems[0].error ?? undefined) : undefined;
      return {
        pending,
        failed,
        total: pending + failed,
        firstError,
        failedItems,
        quarantined,
      };
    }).subscribe({
      next: (result) => setCounts(result),
      error: (err) => console.warn("[useSyncQueue] liveQuery error:", err),
    });

    return () => subscription.unsubscribe();
  }, [shopId, identityKey, isOwner]);

  return counts;
}
