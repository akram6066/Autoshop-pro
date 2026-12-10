"use client";

import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useAuthStore, selectShopId } from "@/stores/authStore";

/**
 * Shown to every member of a suspended business. Suspension is enforced in the database
 * (new records are refused); this banner explains why saves fail. Reads the member's own
 * shop row, which RLS already allows.
 */
export function SuspendedBanner() {
  const shopId = useAuthStore(selectShopId);
  const { data } = useQuery({
    queryKey: ["shop-suspension", shopId],
    enabled: !!shopId,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await createClient()
        .from("shops")
        .select("suspended_at")
        .eq("id", shopId as string)
        .maybeSingle();
      if (error) throw error;
      return data as { suspended_at: string | null } | null;
    },
  });

  if (!data?.suspended_at) return null;
  return (
    <div
      role="alert"
      style={{
        background: "var(--color-danger-light)",
        borderBottom: "1px solid var(--color-danger)",
        color: "var(--color-danger-text)",
        padding: "10px 16px",
        fontSize: "0.875rem",
      }}
    >
      <strong>This business is suspended.</strong> You can view your data, but
      new records can&apos;t be added and existing ones can&apos;t be changed or
      deleted. Please contact support to restore access.
    </div>
  );
}
