"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  useAuthStore,
  selectShopId,
  selectShop,
  selectShops,
  selectPurchasingEnabled,
} from "@/stores/authStore";
import {
  purchasingError,
  rpc,
  useSupplierSummaries,
} from "@/hooks/usePurchasing";
import { formatCurrency } from "@/lib/utils";
import { Section } from "../_components/Section";

export default function PurchasingSettingsPage() {
  const shopId = useAuthStore(selectShopId);
  const shop = useAuthStore(selectShop);
  const shops = useAuthStore(selectShops);
  const setShop = useAuthStore((s) => s.setShop);
  const setShops = useAuthStore((s) => s.setShops);
  const enabled = useAuthStore(selectPurchasingEnabled);
  // Only meaningful while it is on; owner-only RPC (this page is owner-only).
  const { data: summaries = {} } = useSupplierSummaries(
    enabled ? shopId : null,
  );
  const owed = Object.values(summaries).reduce(
    (a, s) => a + Math.max(0, s.outstanding),
    0,
  );

  const [confirmOff, setConfirmOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(next: boolean) {
    if (!shopId || !shop) return;
    setBusy(true);
    setError("");
    try {
      await rpc<{ enabled: boolean; owed: number }>(
        "set_shop_purchasing_enabled",
        {
          p_shop_id: shopId,
          p_enabled: next,
        },
      );
      // Keep the store (and so the menu) in step with the server.
      setShop({ ...shop, purchasing_enabled: next });
      setShops(
        shops.map((s) =>
          s.id === shopId ? { ...s, purchasing_enabled: next } : s,
        ),
      );
      setConfirmOff(false);
      toast.success(next ? "Purchasing is on." : "Purchasing is off.");
    } catch (err) {
      setError(
        purchasingError(err, "Could not change this setting. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Purchasing & suppliers">
      <div className="space-y-4 max-w-2xl">
        <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
          Turn this on if you buy from suppliers and want to record purchases,
          buying costs and what you owe. Leave it off if you only need Inventory
          and POS.
        </p>
        <div className="card p-4 flex items-center justify-between gap-3">
          <div>
            <p className="font-medium">
              {enabled ? "Purchasing is ON" : "Purchasing is OFF"}
            </p>
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              {enabled
                ? "Purchases, Suppliers and the restock list are available."
                : "Those screens are hidden. Stock and sales work as normal."}
            </p>
          </div>
          {enabled ? (
            <button
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() => setConfirmOff(true)}
            >
              Turn off
            </button>
          ) : (
            <button
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => change(true)}
            >
              {busy ? "Saving…" : "Turn on"}
            </button>
          )}
        </div>

        {enabled && confirmOff && (
          <div
            className="card p-4 space-y-3"
            role="group"
            aria-label="Confirm turning purchasing off"
          >
            <p className="text-sm font-medium">Turn purchasing off?</p>
            <ul
              className="text-sm list-disc pl-5 space-y-1"
              style={{ color: "var(--color-ink-secondary)" }}
            >
              <li>
                Nothing is deleted. Turning it back on brings everything back.
              </li>
              <li>
                You can’t turn it off while you still have orders waiting for
                delivery.
              </li>
              {owed > 0 && (
                <li style={{ color: "var(--color-danger)" }}>
                  You still owe suppliers {formatCurrency(owed)}. You won’t see
                  it while purchasing is off.
                </li>
              )}
            </ul>
            <div className="flex gap-2 justify-end">
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => setConfirmOff(false)}
              >
                Cancel
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => change(false)}
              >
                {busy ? "Saving…" : "Yes, turn it off"}
              </button>
            </div>
          </div>
        )}

        {error && (
          <p
            className="text-sm"
            role="alert"
            style={{ color: "var(--color-danger)" }}
          >
            {error}
          </p>
        )}
      </div>
    </Section>
  );
}
