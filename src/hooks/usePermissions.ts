"use client";

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useAuthStore, selectRole, selectShopId } from "@/stores/authStore";
import {
  normalizePermissions,
  type PermissionKey,
  type PermissionMap,
} from "@/lib/permissions";

export const permissionKeys = {
  members: (shopId: string) => ["member-permissions", shopId] as const,
};

/**
 * Keeps the signed-in member's own permissions for the active shop in the auth store.
 * Mount once in the shop layout. Refetches when the shop or role changes, when the
 * window regains focus or the device comes back online (so an owner's change reaches a
 * staff member without a sign-out). Offline, the persisted copy keeps working.
 */
export function useSyncMyPermissions(): void {
  const shopId = useAuthStore(selectShopId);
  const role = useAuthStore(selectRole);
  const setPermissions = useAuthStore((s) => s.setPermissions);

  useEffect(() => {
    // An owner needs no map: they can do everything.
    if (!shopId || role !== "staff") return;
    let cancelled = false;
    const supabase = createClient();

    const load = async () => {
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      const { data, error } = await supabase.rpc("get_my_permissions", {
        p_shop_id: shopId,
      });
      if (cancelled || error) return;
      setPermissions(shopId, normalizePermissions(data));
    };

    void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("online", load);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.removeEventListener("online", load);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [shopId, role, setPermissions]);
}

export interface MemberPermissions {
  user_id: string;
  role: string;
  permissions: Partial<PermissionMap>;
}

/** Owner only: the effective permissions of every non-owner member. */
export function useMemberPermissions(shopId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: shopId
      ? permissionKeys.members(shopId)
      : ["member-permissions-disabled"],
    queryFn: async (): Promise<MemberPermissions[]> => {
      const supabase = createClient();
      const { data, error } = await supabase.rpc("get_member_permissions", {
        p_shop_id: shopId!,
      });
      if (error) throw error;
      return (data ?? []).map((r) => ({
        ...r,
        permissions: normalizePermissions(r.permissions),
      }));
    },
    enabled: !!shopId && enabled,
    staleTime: 1000 * 30,
  });
}

/** Owner only: save a staff member's permissions. */
export function useSetMemberPermissions(shopId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: {
      userId: string;
      permissions: Partial<Record<PermissionKey, boolean>>;
    }) => {
      const supabase = createClient();
      // A request that never answers would leave the Save button on "Saving…" forever with no
      // message. Give up after 20 s so the owner sees an error and can try again.
      const call = (permissions: Record<string, boolean>) =>
        supabase
          .rpc("set_member_permissions", {
            p_shop_id: shopId,
            p_user_id: vars.userId,
            p_permissions: permissions,
          })
          .abortSignal(AbortSignal.timeout(20_000));
      let permissions = vars.permissions as Record<string, boolean>;
      let { data, error } = await call(permissions);
      // The app can be deployed before the database migration that adds a permission key
      // (approve_transfers, 20261213100000). The database then refuses the whole save with
      // "Unknown permission: <key>". Drop that key and save the rest instead of failing
      // every permission change until the migration is applied.
      const unknownKey = /Unknown permission:?\s*"?([a-z_]+)"?/i.exec(
        error?.message ?? "",
      )?.[1];
      if (unknownKey && unknownKey in permissions) {
        permissions = Object.fromEntries(
          Object.entries(permissions).filter(([k]) => k !== unknownKey),
        );
        ({ data, error } = await call(permissions));
      }
      if (error) throw error;
      return normalizePermissions(data);
    },
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: permissionKeys.members(shopId) }),
  });
}
