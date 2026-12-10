"use client";

import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/authStore";
import type { SubInfo } from "@/app/(shop)/settings/_components/PlanUsageSection";

async function fetchSubscription(): Promise<SubInfo | null> {
  const res = await fetch("/api/subscription/status");
  if (!res.ok) throw new Error("Failed to load subscription");
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data as SubInfo;
}

export function useSubscription() {
  // The subscription is PER USER (/api/subscription/status reads the caller's own), so the key
  // carries the user: another account can never be served this entry. Prefix invalidation of
  // ["subscription"] still matches.
  const userId = useAuthStore((s) => s.userId);
  const { data: sub = null, isLoading: subLoading } = useQuery({
    queryKey: ["subscription", userId ?? "unknown-user"],
    queryFn: fetchSubscription,
    staleTime: 1000 * 60 * 5,
    retry: 2,
  });

  return { sub, subLoading };
}
