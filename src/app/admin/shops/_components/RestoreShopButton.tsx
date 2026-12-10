"use client";

import { useTransition, useState } from "react";
import { restoreShop, permanentlyDeleteShop } from "../_actions";
import { RestoreModal } from "./RestoreModal";
import { DestroyModal } from "./DestroyModal";

export function RestoreShopButton({
  shopId,
  shopName,
}: {
  shopId: string;
  shopName: string;
}) {
  const [modal, setModal] = useState<"restore" | "destroy" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function handleRestore() {
    setError(null);
    startTransition(async () => {
      try {
        const result = await restoreShop(shopId);
        if (result.ok) {
          setModal(null);
        } else {
          setError(result.message);
        }
      } catch {
        setError(
          "Your admin session may have expired or the request failed. Reload the page and try again.",
        );
      }
    });
  }

  function handleDestroy(confirmName: string, reason: string) {
    setError(null);
    startTransition(async () => {
      try {
        const result = await permanentlyDeleteShop(shopId, confirmName, reason);
        if (result.ok) {
          setModal(null);
        } else {
          setError(result.message); // keep the modal open so the admin can read it
        }
      } catch {
        setError(
          "Your admin session may have expired or the request failed. Reload the page and try again.",
        );
      }
    });
  }

  return (
    <>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          className="btn btn-sm"
          onClick={() => setModal("restore")}
          disabled={pending}
          style={{
            background: "#dcfce7",
            color: "#15803d",
            borderColor: "#86efac",
          }}
        >
          <svg width="13" height="13" fill="none" viewBox="0 0 24 24">
            <path
              d="M1 4v6h6M23 20v-6h-6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M20.49 9A9 9 0 005.64 5.64L1 10M23 14l-4.64 4.36A9 9 0 013.51 15"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Restore
        </button>
        <button
          className="btn btn-sm"
          onClick={() => setModal("destroy")}
          disabled={pending}
          style={{
            background: "#fee2e2",
            color: "#dc2626",
            borderColor: "#fca5a5",
          }}
        >
          <svg width="13" height="13" fill="none" viewBox="0 0 24 24">
            <path
              d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Delete Forever
        </button>
      </div>

      {modal === "restore" && (
        <RestoreModal
          shopName={shopName}
          pending={pending}
          error={error}
          onRestore={handleRestore}
          onClose={() => {
            if (pending) return;
            setError(null);
            setModal(null);
          }}
        />
      )}

      {modal === "destroy" && (
        <DestroyModal
          shopName={shopName}
          pending={pending}
          error={error}
          onDestroy={handleDestroy}
          onClose={() => {
            if (pending) return;
            setError(null);
            setModal(null);
          }}
        />
      )}
    </>
  );
}
