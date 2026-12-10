/**
 * Which shops the transfer dialog offers as a destination.
 *
 * The database allows a transfer into ANOTHER shop only when the caller is the OWNER of BOTH
 * shops (staff, or an owner of just one of the two, is refused). This mirrors that rule so the
 * dialog never offers a shop the database will refuse. The database is still the authority:
 * this only keeps the choices honest.
 */
export interface TransferShop {
  id: string;
  name: string;
  role: string;
}

export function transferDestinationShops<T extends TransferShop>(
  shops: readonly T[],
  currentShopId: string | null,
): T[] {
  if (!currentShopId) return [];
  const current = shops.find((s) => s.id === currentShopId);
  if (!current) return [];
  if (current.role !== "owner") return [current];
  return shops.filter((s) => s.id === currentShopId || s.role === "owner");
}
