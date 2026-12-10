"use client";

import { useEffect, useState } from "react";
import { liveQuery } from "dexie";
import { getDb } from "@/lib/db/instance";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import {
  buildHeldOperations,
  type HeldOperation,
} from "@/lib/sync/recoverySummary";
import { useAuthStore, selectIsOwner } from "@/stores/authStore";
import type { SyncCommand } from "@/types/app";

/**
 * The shop's HELD (quarantined) operations for an owner to review, live from
 * IndexedDB. The cached role only decides what is SHOWN: every action is
 * re-verified against the server in lib/sync (and again by /api/sync).
 */
export function useHeldOperations(shopId: string | null): HeldOperation[] {
  const [items, setItems] = useState<HeldOperation[]>([]);
  const identityKey = useAuthStore((s) => s.user?.id ?? s.userId ?? null);
  const isOwner = useAuthStore(selectIsOwner);

  useEffect(() => {
    const subscription = liveQuery(async (): Promise<HeldOperation[]> => {
      if (!shopId || !isOwner) return [];
      const db = getDb();
      const held = await db.sync_queue
        .where("shop_id")
        .equals(shopId)
        .filter(isQuarantinedEntry)
        .toArray();
      const recoveryEntries = new Map<string, SyncCommand>();
      for (const e of held) {
        const key = e.recovery?.entry_id;
        if (!key) continue;
        const r = await db.sync_queue.get(key);
        if (r) recoveryEntries.set(key, r);
      }
      return buildHeldOperations(held, recoveryEntries);
    }).subscribe({
      next: setItems,
      error: (err) => console.warn("[useHeldOperations] liveQuery error:", err),
    });
    return () => subscription.unsubscribe();
  }, [shopId, identityKey, isOwner]);

  return items;
}
