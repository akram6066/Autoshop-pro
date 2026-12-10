"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useAuthStore, selectRole } from "@/stores/authStore";
import { canDoIn, type PermissionKey } from "@/lib/permissions";

/**
 * Like OwnerGuard, but a staff member the owner granted `permission` may also pass.
 * Owners always pass. Display only: the database refuses the data and the actions.
 */
export function PermissionGuard({
  permission,
  children,
}: {
  permission: PermissionKey;
  children: ReactNode;
}) {
  const router = useRouter();
  const role = useAuthStore(selectRole);
  const allowed = useAuthStore((s) => canDoIn(s, permission));

  useEffect(() => {
    // role is null while the store is still hydrating: wait for it.
    if (role !== null && !allowed) router.replace("/dashboard");
  }, [role, allowed, router]);

  if (role === null || !allowed) return null;
  return <>{children}</>;
}
