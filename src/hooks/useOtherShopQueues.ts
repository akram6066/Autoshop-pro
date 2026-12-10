"use client";

import { useEffect, useState } from "react";
import { liveQuery } from "dexie";
import { getDb } from "@/lib/db/instance";
import { getOtherShopQueues, type OtherShopQueue } from "@/lib/sync/queue";
import { useAuthStore } from "@/stores/authStore";

/**
 * The signed-in user's OWN unsynced entries in shops other than the active
 * one, live from IndexedDB (read-only). A cheap liveQuery over the queue's
 * (id, status, shop) tuples only signals "something changed"; the numbers come
 * from getOtherShopQueues, which applies the ownership rules.
 */
export function useOtherShopQueues(
  activeShopId: string | null,
): OtherShopQueue[] {
  const [items, setItems] = useState<OtherShopQueue[]>([]);
  const identityKey = useAuthStore((s) => s.user?.id ?? s.userId ?? null);

  useEffect(() => {
    let cancelled = false;
    const subscription = liveQuery(async () =>
      (await getDb().sync_queue.toArray())
        .map((e) => `${e.id}:${e.status}:${e.shop_id}`)
        .join("|"),
    ).subscribe({
      next: () => {
        getOtherShopQueues(activeShopId ?? "")
          .then((rows) => {
            if (!cancelled) setItems(rows);
          })
          .catch((err) =>
            console.warn("[useOtherShopQueues] read failed:", err),
          );
      },
      error: (err) => console.warn("[useOtherShopQueues] liveQuery:", err),
    });
    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [activeShopId, identityKey]);

  return items;
}
