"use client";

import { useState, useTransition } from "react";
import { setBusinessSuspension } from "../_actions";

/** Suspend / reactivate with a confirmation dialog; suspending requires a written reason. */
export function SuspendBusinessButton({
  shopId,
  shopName,
  suspended,
}: {
  shopId: string;
  shopName: string;
  suspended: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit() {
    setError(null);
    start(async () => {
      try {
        const res = await setBusinessSuspension(shopId, !suspended, reason);
        if (res.ok) {
          setOpen(false);
          setReason("");
        } else setError(res.message);
      } catch {
        setError("The request failed. Reload the page and try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        className={suspended ? "btn btn-secondary btn-sm" : "btn btn-sm"}
        style={
          suspended
            ? undefined
            : {
                background: "#fef3c7",
                color: "#92400e",
                border: "1px solid #fcd34d",
              }
        }
        onClick={() => setOpen(true)}
      >
        {suspended ? "Reactivate business" : "Suspend business"}
      </button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="suspend-title"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.5)",
            display: "grid",
            placeItems: "center",
            zIndex: 60,
            padding: 16,
          }}
        >
          <div
            style={{
              background: "white",
              borderRadius: 12,
              padding: 22,
              width: "100%",
              maxWidth: 440,
            }}
          >
            <h2
              id="suspend-title"
              style={{
                fontSize: "1.0625rem",
                fontWeight: 700,
                margin: "0 0 8px",
              }}
            >
              {suspended ? "Reactivate" : "Suspend"} {shopName}?
            </h2>
            <p
              style={{
                fontSize: "0.875rem",
                color: "#475569",
                margin: "0 0 12px",
              }}
            >
              {suspended
                ? "The business will be able to add sales, products and other records again."
                : "Members can still sign in and view their data, but they can't add, edit or delete sales, products, customers, stock, suppliers or invites until you reactivate. Nothing is deleted."}
            </p>
            {!suspended && (
              <label style={{ fontSize: "0.8125rem", fontWeight: 600 }}>
                Reason (recorded in the audit trail)
                <textarea
                  className="input"
                  rows={3}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  style={{ width: "100%", marginTop: 4 }}
                />
              </label>
            )}
            {error && (
              <p
                role="alert"
                style={{
                  color: "#dc2626",
                  fontSize: "0.8125rem",
                  margin: "8px 0 0",
                }}
              >
                {error}
              </p>
            )}
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: 8,
                marginTop: 16,
              }}
            >
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setOpen(false)}
                disabled={pending}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={submit}
                disabled={pending || (!suspended && reason.trim().length < 5)}
              >
                {pending ? "Saving…" : suspended ? "Reactivate" : "Suspend"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
