"use client";

import {
  useAuthStore,
  selectPermissions,
  selectRole,
} from "@/stores/authStore";

/** Tells a view-only staff member why changes are refused. The database enforces it; this only explains. */
export function ReadOnlyBanner() {
  const role = useAuthStore(selectRole);
  const permissions = useAuthStore(selectPermissions);
  if (role !== "staff" || permissions?.read_only !== true) return null;
  return (
    <div
      role="status"
      style={{
        background: "var(--color-surface-2)",
        borderBottom: "1px solid var(--color-border)",
        color: "var(--color-ink-secondary)",
        padding: "10px 16px",
        fontSize: "0.875rem",
      }}
    >
      You have view-only access. You can look at stock, sales and customers, but
      not change anything. Ask the shop owner if you need more access.
    </div>
  );
}
