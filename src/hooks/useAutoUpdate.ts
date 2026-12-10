"use client";

import { useEffect } from "react";

// Returning to the app after it sat in the background this long counts as a fresh start.
const AWAY_MS = 5 * 60 * 1000;

/**
 * Keeps an installed / long-open app on the latest deployment without the user doing anything.
 *
 * Taps are covered by Next itself (`deploymentId` in next.config.ts forces a full page load on the
 * first navigation after a new deploy). This covers the case where the app is brought back to the
 * foreground after being away a while: if a newer deployment exists, reload right then, before the
 * user has started anything, so it just looks like the app opening.
 */
export function useAutoUpdate() {
  useEffect(() => {
    const current = document.documentElement.dataset.dplId;
    if (!current) return; // local dev / no deployment id configured

    let hiddenAt: number | null = null;

    const onVisibility = async () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const wasAway = hiddenAt !== null && Date.now() - hiddenAt >= AWAY_MS;
      hiddenAt = null;
      if (!wasAway || !navigator.onLine) return;
      try {
        const res = await fetch("/api/version", { cache: "no-store" });
        if (!res.ok) return;
        const { id } = (await res.json()) as { id?: string };
        if (id && id !== current) window.location.reload();
      } catch {
        // offline or transient: try again next time the app returns
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
}
