"use client";

import { useAuthStore } from "@/stores/authStore";
import { canDoIn, type PermissionKey } from "@/lib/permissions";

/** Whether the current member may do `key` in the active shop. Owners always may. Display only; the server decides. */
export function useCan(key: PermissionKey): boolean {
  return useAuthStore((s) => canDoIn(s, key));
}
