import { useAuthStore } from "@/stores/authStore";
import { canDo, canDoIn } from "@/lib/permissions";
import { canSetPrices } from "@/lib/products/pricePolicy";

interface AdminSource {
  profile?: { is_admin?: boolean | null } | null;
  platformAdminUserId?: string | null;
  userId?: string | null;
}

/** The live profile when loaded, else the persisted last-known server value. */
function isKnownAdmin(s: AdminSource): boolean {
  if (s.profile) return s.profile.is_admin === true;
  return (
    !!s.platformAdminUserId && s.platformAdminUserId === (s.userId ?? null)
  );
}

/**
 * True for an owner of the active shop or a platform admin (see pricePolicy).
 * The admin flag survives an offline cold start (persisted hint); it only
 * decides what the client sends: the database re-checks every price write.
 */
export function useCanSetPrices(): boolean {
  return useAuthStore((s) =>
    canSetPrices({
      role: s.role,
      isAdmin: isKnownAdmin(s),
      granted: canDoIn(s, "manage_prices"),
    }),
  );
}

/** Non-hook form for mutation functions: the role of `shopId` right now. */
export function canSetPricesIn(shopId: string): boolean {
  const s = useAuthStore.getState();
  const role = s.shops.find((x) => x.id === shopId)?.role ?? s.role;
  // The granted permissions describe the active shop only; another shop falls back to its role.
  const granted =
    s.permissionsShopId === shopId &&
    canDo(role, s.permissions, "manage_prices");
  return canSetPrices({ role, isAdmin: isKnownAdmin(s), granted });
}
