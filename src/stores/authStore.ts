import { create } from "zustand";
import { setSentryUser, clearSentryUser } from "@/lib/monitoring/sentry";
import { cancelShopQueries } from "@/lib/query/client";
import { devtools, persist } from "zustand/middleware";
import type { User } from "@supabase/supabase-js";
import type { Profile, Shop, ShopWithRole, UserRole } from "@/types/app";
import {
  activePermissions,
  canDoIn,
  type PermissionKey,
  type PermissionMap,
} from "@/lib/permissions";

interface AuthState {
  user: User | null;
  profile: Profile | null;
  // Active shop (the one currently being used)
  shop: Shop | null;
  // All shops this user belongs to
  shops: ShopWithRole[];
  role: UserRole | null;
  shopId: string | null;
  // Subscription plan name — null while loading, 'trial' | 'pro' | 'ultra_pro' once fetched
  planName: string | null;
  /**
   * Last Supabase user id verified on this device (set from getUser() in
   * setAll, or from the live Supabase session). Persisted so an offline cold
   * start can still stamp new queue entries. It is a fallback only: it never
   * authorizes syncing, and it is overridden whenever a session is available.
   * Cleared on sign-out together with the rest of the persisted store.
   */
  userId: string | null;
  /**
   * profiles.is_admin as last read from the server, persisted because `profile`
   * is not: an offline cold start would otherwise treat a platform admin as
   * staff and silently drop their price edits. A HINT only (it decides what
   * the client sends, never what is allowed): the database re-checks every
   * write, overwritten by every online profile load, cleared on reset.
   * It stores WHICH user was an admin (not a bare boolean) and only counts
   * while `userId` is that same user, so a hint can never carry over to
   * another account on the same device.
   */
  platformAdminUserId: string | null;
  /**
   * The owner-granted permissions of the signed-in staff member in the ACTIVE shop, as last read
   * from the server (get_my_permissions) and persisted for offline use. null = not loaded yet,
   * which behaves as the defaults. A display hint only: the database enforces every action.
   * `permissionsShopId` says which shop the map belongs to, so it is never applied to another.
   */
  permissions: Partial<PermissionMap> | null;
  permissionsShopId: string | null;

  setPermissions: (
    shopId: string,
    permissions: Partial<PermissionMap> | null,
  ) => void;
  setUser: (user: User | null) => void;
  setVerifiedUserId: (userId: string | null) => void;
  setProfile: (profile: Profile | null) => void;
  setShop: (shop: Shop | null) => void;
  setShops: (shops: ShopWithRole[]) => void;
  setPlanName: (planName: string | null) => void;
  switchShop: (shop: ShopWithRole) => Promise<void>;
  setAll: (
    user: User | null,
    profile: Profile | null,
    shop: Shop | null,
    shops?: ShopWithRole[],
  ) => void;
  reset: () => void;
}

const initialState = {
  user: null,
  profile: null,
  shop: null,
  shops: [],
  role: null,
  shopId: null,
  planName: null,
  userId: null,
  platformAdminUserId: null,
  permissions: null,
  permissionsShopId: null,
};

export const useAuthStore = create<AuthState>()(
  devtools(
    persist(
      (set, get) => ({
        ...initialState,

        setUser: (user) => set({ user }, false, "setUser"),

        setVerifiedUserId: (userId) =>
          set({ userId }, false, "setVerifiedUserId"),

        // role removed — role is per-shop, set only by setAll() and switchShop()
        setProfile: (profile) =>
          set(
            {
              profile,
              shopId: profile?.shop_id ?? null,
              platformAdminUserId:
                profile?.is_admin === true ? profile.id : null,
            },
            false,
            "setProfile",
          ),

        setShop: (shop) =>
          set({ shop, shopId: shop?.id ?? null }, false, "setShop"),

        setShops: (shops) => set({ shops }, false, "setShops"),

        setPlanName: (planName) => set({ planName }, false, "setPlanName"),

        setPermissions: (shopId, permissions) =>
          set(
            { permissions, permissionsShopId: shopId },
            false,
            "setPermissions",
          ),

        // Switch active shop — calls Supabase RPC then updates local state
        switchShop: async (shopWithRole) => {
          const { createClient } = await import("@/lib/supabase/client");
          const supabase = createClient();
          await supabase.rpc("switch_active_shop", {
            p_shop_id: shopWithRole.id,
          });
          // Stop the previous shop's in-flight requests. Its cached data stays under its own
          // shop-scoped keys; nothing of it can be read through the new shop's keys.
          const previousShopId = get().shopId;
          if (previousShopId && previousShopId !== shopWithRole.id) {
            cancelShopQueries(previousShopId);
          }
          set(
            {
              shop: shopWithRole,
              shopId: shopWithRole.id,
              role: shopWithRole.role,
              // The previous shop's grants must never apply to this one.
              permissions: null,
              permissionsShopId: null,
            },
            false,
            "switchShop",
          );
        },

        setAll: (user, profile, shop, shops = []) => {
          if (user) setSentryUser(user.id);
          else clearSentryUser();
          return set(
            {
              user,
              profile,
              shop,
              shops,
              role: profile?.role ?? null,
              shopId: shop?.id ?? profile?.shop_id ?? null,
              // setAll is only called with a user verified by getUser().
              userId: user?.id ?? null,
              platformAdminUserId:
                profile?.is_admin === true ? (user?.id ?? profile.id) : null,
            },
            false,
            "setAll",
          );
        },

        reset: () => {
          clearSentryUser();
          set(initialState, false, "reset");
        },
      }),
      {
        name: "autoshop-auth",
        // Prevent auto-rehydration from localStorage on the client's first render.
        // Without this, server renders null state but client immediately renders
        // persisted state — React sees a mismatch, throws a hydration error, and
        // the broken subtree loses its event handlers (buttons stop working).
        // We call useAuthStore.persist.rehydrate() manually inside init() instead,
        // which runs after hydration is complete and is always safe.
        skipHydration: true,
        partialize: (state) => ({
          shop: state.shop,
          shops: state.shops,
          role: state.role,
          shopId: state.shopId,
          userId: state.userId,
          platformAdminUserId: state.platformAdminUserId,
          permissions: state.permissions,
          permissionsShopId: state.permissionsShopId,
        }),
      },
    ),
    { name: "AuthStore" },
  ),
);

/**
 * The persisted store (shop, role, shops, userId) was written by `persistedUserId`. It may only be
 * used for the session that `verifiedUserId` (from getUser()) proves. Differing, both known, means
 * the persisted state belongs to ANOTHER account (a sign-out whose cleanup never ran, a swapped
 * session): it must be discarded, never shown. Unknown on either side is not a mismatch (an
 * offline cold start keeps its persisted state).
 */
export function isForeignPersistedSession(
  persistedUserId: string | null | undefined,
  verifiedUserId: string | null | undefined,
): boolean {
  return (
    !!persistedUserId && !!verifiedUserId && persistedUserId !== verifiedUserId
  );
}

export const selectUser = (s: AuthState) => s.user;
export const selectProfile = (s: AuthState) => s.profile;
export const selectShop = (s: AuthState) => s.shop;
export const selectShops = (s: AuthState) => s.shops;
export const selectRole = (s: AuthState) => s.role;
/** Server-read admin flag: the live profile when loaded, else the persisted hint. */
export const selectIsPlatformAdmin = (s: AuthState) =>
  s.profile
    ? s.profile.is_admin === true
    : s.platformAdminUserId !== null && s.platformAdminUserId === s.userId;
export const selectShopId = (s: AuthState) => s.shopId;
/** Purchasing / suppliers are on unless the owner turned them off (undefined = on). */
export const selectPurchasingEnabled = (s: AuthState) =>
  s.shop?.purchasing_enabled !== false;
export const selectPlanName = (s: AuthState) => s.planName;
export const selectIsPaidPlan = (s: AuthState) =>
  s.planName !== null && s.planName !== "trial" && s.planName !== "free";
export const selectIsOwner = (s: AuthState) => s.role === "owner";
/** Permissions that belong to the active shop (a map left from another shop counts as not loaded). */
export const selectPermissions = (s: AuthState) => activePermissions(s);
/** Stable boolean selector: can the current member do `key` in the active shop? Owners always can. */
export const selectCan = (key: PermissionKey) => (s: AuthState) =>
  canDoIn(s, key);
export const selectIsStaff = (s: AuthState) => s.role === "staff";
export const selectHasShop = (s: AuthState) => s.shopId !== null;
export const selectHasMultipleShops = (s: AuthState) => s.shops.length > 1;
