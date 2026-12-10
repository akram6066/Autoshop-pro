"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { QueryClientProvider } from "@tanstack/react-query";
import { flushOtherOwnQueues, flushQueue } from "@/lib/sync/queue";
import { useAuthStore } from "@/stores/authStore";
import { createClient } from "@/lib/supabase/client";
import { useAutoUpdate } from "@/hooks/useAutoUpdate";
import {
  adoptPendingQueryClient,
  getCurrentQueryClient,
  getQueryClientSnapshot,
  handleAuthIdentityEvent,
  subscribeQueryClient,
} from "@/lib/query/client";

function requestSync() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.ready.then((reg) => {
    if ("sync" in reg) {
      (
        reg as unknown as { sync: { register: (tag: string) => Promise<void> } }
      ).sync
        .register("sync-queue")
        .catch(() => {
          navigator.serviceWorker.controller?.postMessage({
            type: "SYNC_REQUESTED",
          });
        });
    } else {
      navigator.serviceWorker.controller?.postMessage({
        type: "SYNC_REQUESTED",
      });
    }
  });
}

export function Providers({ children }: { children: ReactNode }) {
  useAutoUpdate();

  // One React Query client per authenticated identity (lib/query/client.ts): it is replaced on
  // sign-out and when a different user signs in, so no cache entry of one account is readable by
  // the next. Components get the current one from context.
  const [querySnapshot, setQuerySnapshot] = useState(getQueryClientSnapshot);
  const queryClient = querySnapshot.client;

  // After a sign-out React keeps the old client until the old pages are gone; a route change means
  // they are (see adoptPendingQueryClient). The provider re-renders with the current client then.
  const pathname = usePathname();
  useEffect(() => {
    adoptPendingQueryClient();
  }, [pathname]);

  useEffect(() => {
    const sync = () => setQuerySnapshot(getQueryClientSnapshot());
    const unsubscribe = subscribeQueryClient(sync);
    sync(); // a replacement between the first render and this effect
    return unsubscribe;
  }, []);

  // Identity changes, for every route group (login, shop, admin). The callback is synchronous on
  // purpose: awaiting Supabase calls inside onAuthStateChange can deadlock the auth lock.
  useEffect(() => {
    const {
      data: { subscription },
    } = createClient().auth.onAuthStateChange((event, session) => {
      handleAuthIdentityEvent(event, session?.user?.id);
    });
    return () => subscription.unsubscribe();
  }, []);

  // Note: Zustand rehydration is handled exclusively in ShopLayout.init()
  // after hydration is complete. Do NOT call rehydrate() here — it would
  // overwrite freshly-fetched server state with stale localStorage values.

  // Register Service Worker — only in production.
  // In dev, cache-first for /_next/static/ causes hydration mismatches because
  // the SW serves stale JS bundles after every hot-reload/recompile.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") {
      // Unregister any previously installed SW so it stops intercepting fetches.
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => regs.forEach((r) => r.unregister()))
        .catch(() => {});
      return;
    }
    navigator.serviceWorker
      .register("/sw.js")
      .catch((err) => console.warn("[SW] Registration failed:", err));
  }, []);

  // Sync on reconnect and tab focus
  useEffect(() => {
    const handleOnline = () => requestSync();
    const handleVisibility = () => {
      if (document.visibilityState === "visible") requestSync();
    };

    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  // Listen for background sync requests from the Service Worker
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const handleMessage = (event: MessageEvent) => {
      if (event.data?.type === "SYNC_REQUESTED") {
        const shopId = useAuthStore.getState().shopId;
        if (shopId) {
          flushQueue(shopId).catch(console.warn);
          // Entries of shops that are not the active one (e.g. after removal)
          // go through the same server-authorized path; see ownEntries.ts.
          flushOtherOwnQueues(shopId).catch(console.warn);
        }
      }
    };

    navigator.serviceWorker.addEventListener("message", handleMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", handleMessage);
    };
  }, []);

  // Periodically flush the sync queue to prevent items from getting stuck in "pending" (blue dot) indefinitely
  // if previous flushes failed but didn't exhaust their retry limit.
  useEffect(() => {
    const interval = setInterval(() => {
      const shopId = useAuthStore.getState().shopId;
      if (shopId && navigator.onLine) {
        flushOtherOwnQueues(shopId).catch(console.warn);
        flushQueue(shopId)
          .then(() => {
            // The client of the identity that is current NOW (it may have been replaced while
            // the flush ran).
            const qc = getCurrentQueryClient();
            qc.invalidateQueries({
              predicate: (query) =>
                query.queryKey[0] === "dashboard-today-sales" &&
                query.queryKey[1] === shopId,
            });
            qc.invalidateQueries({
              predicate: (query) =>
                query.queryKey[0] === "dashboard-monthly-sales-count" &&
                query.queryKey[1] === shopId,
            });
          })
          .catch(console.warn);
      }
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  // Listen for manual sync clearing to invalidate UI state
  useEffect(() => {
    const handleSyncCleared = (e: Event) => {
      const customEvent = e as CustomEvent;
      const shopId = customEvent.detail?.shopId;
      if (shopId) {
        const qc = getCurrentQueryClient();
        qc.invalidateQueries({ queryKey: ["products", shopId] });
        qc.invalidateQueries({
          queryKey: ["variants", "shop", shopId],
        });
      }
    };
    window.addEventListener("autoshop_sync_cleared", handleSyncCleared);
    return () =>
      window.removeEventListener("autoshop_sync_cleared", handleSyncCleared);
  }, []);

  // Prune old IndexedDB data every 24 hours
  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    import("@/lib/db/instance").then(({ pruneOldData }) => {
      pruneOldData();
      interval = setInterval(pruneOldData, 24 * 60 * 60 * 1000);
    });
    return () => clearInterval(interval);
  }, []);

  return (
    <QueryClientProvider key={querySnapshot.remountKey} client={queryClient}>
      {children}
    </QueryClientProvider>
  );
}
