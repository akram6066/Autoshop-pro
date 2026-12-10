"use client";

import { useState, useTransition } from "react";
import { setUserSuspension } from "../_actions";

/** Suspend (needs a reason) or reactivate a user account, with a confirmation dialog. */
export function SuspendUserButton({
  userId,
  userName,
  suspended,
}: {
  userId: string;
  userName: string;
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
        const res = await setUserSuspension(userId, !suspended, reason);
        if (res.ok) {
          setOpen(false);
          setReason("");
        } else setError(res.error);
      } catch {
        setError("The request failed. Reload and try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        style={{
          padding: "5px 12px",
          borderRadius: 6,
          fontSize: "0.8125rem",
          fontWeight: 600,
          background: suspended ? "#dcfce7" : "#fef3c7",
          color: suspended ? "#15803d" : "#92400e",
          border: "1px solid transparent",
          cursor: "pointer",
        }}
      >
        {suspended ? "Reactivate" : "Suspend"}
      </button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${suspended ? "Reactivate" : "Suspend"} ${userName}`}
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
              maxWidth: 420,
            }}
          >
            <h2
              style={{
                fontSize: "1.0625rem",
                fontWeight: 700,
                margin: "0 0 8px",
              }}
            >
              {suspended ? "Reactivate" : "Suspend"} {userName}?
            </h2>
            <p
              style={{
                fontSize: "0.875rem",
                color: "#475569",
                margin: "0 0 12px",
              }}
            >
              {suspended
                ? "They will be able to sign in again."
                : "They will not be able to sign in. Their data is kept and nothing is deleted."}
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
