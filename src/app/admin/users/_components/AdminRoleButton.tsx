"use client";

import { useState, useTransition } from "react";
import { setAdminRole } from "../_actions";
import {
  ADMIN_ROLES,
  ADMIN_ROLE_LABELS,
  type AdminRole,
} from "@/lib/admin/permissions";

interface Props {
  userId: string;
  userName: string;
  currentRole: AdminRole | null;
  isSelf: boolean;
}

/** Grant, change or revoke a platform role. The server enforces permission, the self-change rule
 *  and the "last Super Admin" rule; this dialog only collects the choice and a reason. */
export function AdminRoleButton({
  userId,
  userName,
  currentRole,
  isSelf,
}: Props) {
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState<AdminRole | "none">(
    currentRole ?? "support_admin",
  );
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (isSelf) return null;

  function save() {
    setError(null);
    startTransition(async () => {
      try {
        const res = await setAdminRole(
          userId,
          role === "none" ? null : role,
          reason,
        );
        if (res.ok) setOpen(false);
        else setError(res.error);
      } catch {
        setError("Request failed. Reload the page and try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-sm btn-secondary"
        onClick={() => setOpen(true)}
        disabled={pending}
      >
        {currentRole ? "Change role" : "Make admin"}
      </button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: 16,
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !pending) setOpen(false);
          }}
        >
          <div
            style={{
              background: "white",
              borderRadius: 14,
              padding: 24,
              width: 420,
              maxWidth: "100%",
            }}
          >
            <h2 style={{ fontSize: "1rem", fontWeight: 700, marginBottom: 6 }}>
              Admin access for {userName}
            </h2>
            <p
              style={{
                fontSize: "0.8125rem",
                color: "#64748b",
                marginBottom: 16,
              }}
            >
              The role decides which admin pages and actions this person can
              use. This change is recorded in the audit trail.
            </p>
            <label
              style={{
                display: "block",
                fontSize: "0.8125rem",
                fontWeight: 600,
                marginBottom: 6,
              }}
            >
              Role
            </label>
            <select
              className="input"
              value={role}
              onChange={(e) => setRole(e.target.value as AdminRole | "none")}
              style={{ marginBottom: 14 }}
            >
              {ADMIN_ROLES.map((r) => (
                <option key={r} value={r}>
                  {ADMIN_ROLE_LABELS[r]}
                </option>
              ))}
              {currentRole && <option value="none">Remove admin access</option>}
            </select>
            <label
              style={{
                display: "block",
                fontSize: "0.8125rem",
                fontWeight: 600,
                marginBottom: 6,
              }}
            >
              Reason (optional)
            </label>
            <input
              className="input"
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
              style={{ marginBottom: 14 }}
            />
            {error && (
              <p
                role="alert"
                style={{
                  fontSize: "0.8125rem",
                  color: "#dc2626",
                  marginBottom: 12,
                }}
              >
                {error}
              </p>
            )}
            <div
              style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}
            >
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setOpen(false)}
                disabled={pending}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={save}
                disabled={pending}
              >
                {pending ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
