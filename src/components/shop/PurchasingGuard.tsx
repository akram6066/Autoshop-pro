"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useAuthStore, selectPurchasingEnabled } from "@/stores/authStore";

/**
 * Wraps the Purchases and Suppliers areas. When the owner has turned purchasing off, a direct
 * link or a bookmark shows a clear message instead of the screen (hiding the menu alone is not
 * enough). The database still enforces who may do what; this is about not showing a feature the
 * shop switched off. A stale cached shop without the setting counts as ON.
 */
export function PurchasingGuard({ children }: { children: ReactNode }) {
  const enabled = useAuthStore(selectPurchasingEnabled);
  if (enabled) return <>{children}</>;
  return (
    <div className="card p-8 text-center space-y-3 max-w-xl mx-auto">
      <h1 className="text-xl font-display">
        Purchasing is turned off for this shop
      </h1>
      <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
        Purchases, suppliers and supplier payments are hidden. Your stock and
        sales are not affected, and nothing was deleted.
      </p>
      <Link
        href="/settings/purchasing"
        className="btn btn-primary btn-sm inline-flex"
      >
        Turn purchasing on
      </Link>
    </div>
  );
}
