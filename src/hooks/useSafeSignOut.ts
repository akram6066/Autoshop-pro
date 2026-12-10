"use client";

import { useState } from "react";
import { prepareSignOut, unsyncedWarning } from "@/lib/auth/safeSignOut";

/**
 * Safe sign-out flow: sync first; if anything is still unsynced, show a
 * warning and sign out only after the user confirms. Never deletes unsynced
 * work (the SIGNED_OUT handler uses clearLocalDataPreservingQueue).
 *
 * `signOut` performs the actual Supabase sign-out.
 */
export function useSafeSignOut(signOut: () => Promise<void>) {
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const requestSignOut = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const readiness = await prepareSignOut();
      if (readiness.remaining > 0) {
        setWarning(unsyncedWarning(readiness));
        return;
      }
      await signOut();
    } finally {
      setBusy(false);
    }
  };

  const confirmSignOut = async () => {
    setWarning(null);
    await signOut();
  };

  return {
    warning,
    requestSignOut,
    confirmSignOut,
    cancelSignOut: () => setWarning(null),
  };
}
