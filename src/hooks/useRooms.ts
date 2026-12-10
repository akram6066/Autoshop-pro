"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { getLocalRooms, seedRooms } from "@/lib/db/instance";
import { roomSchema, parseOrThrow } from "@/lib/validations/domain";
import { inventoryLevelKeys } from "@/hooks/useInventoryLevels";
import { productKeys } from "@/hooks/useProducts";
import type { Room } from "@/types/app";

export const roomKeys = {
  all: (shopId: string) => ["rooms", shopId] as const,
};

export function useRooms(shopId: string | null) {
  return useQuery({
    queryKey: shopId ? roomKeys.all(shopId) : ["rooms-disabled"],
    queryFn: async (): Promise<Room[]> => {
      try {
        const { data, error } = await createClient()
          .from("rooms")
          .select("*")
          .eq("shop_id", shopId!)
          .order("name");
        if (error) throw error;
        await seedRooms(shopId!, data as Room[]);
        return data as Room[];
      } catch (err) {
        console.warn("[useRooms] Supabase fetch failed, using IndexedDB:", err);
        return getLocalRooms(shopId!);
      }
    },
    enabled: !!shopId,
    staleTime: 1000 * 60 * 5,
  });
}

export function useCreateRoom(shopId: string | null) {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({ name }: { name: string }) => {
      if (!shopId) throw new Error("No active shop");
      const validated = parseOrThrow(roomSchema, { name });
      const { data, error } = await supabase
        .from("rooms")
        .insert({ shop_id: shopId, name: validated.name })
        .select()
        .single();
      if (error) throw error;
      const currentRooms = await getLocalRooms(shopId);
      await seedRooms(shopId, [...currentRooms, data as Room]);
      return data as Room;
    },
    onSuccess: () => {
      if (shopId) {
        qc.invalidateQueries({ queryKey: roomKeys.all(shopId) });
      }
    },
  });
}

export function useUpdateRoom(shopId: string | null) {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({ roomId, name }: { roomId: string; name: string }) => {
      if (!shopId) throw new Error("No active shop");
      const validated = parseOrThrow(roomSchema, { name });
      const { data, error } = await supabase
        .from("rooms")
        .update({ name: validated.name })
        .eq("id", roomId)
        .eq("shop_id", shopId)
        .select()
        .single();
      if (error) throw error;
      const currentRooms = await getLocalRooms(shopId);
      const updated = currentRooms.map((r) =>
        r.id === roomId ? (data as Room) : r,
      );
      await seedRooms(shopId, updated);
      return data as Room;
    },
    onSuccess: () => {
      if (shopId) {
        qc.invalidateQueries({ queryKey: roomKeys.all(shopId) });
      }
    },
  });
}

/**
 * Pre-check for deleting a location: how many stock rows in it hold units
 * (archived products included: a level row does not care) and how many products
 * use it as their default location (also archived, products.room_id is RESTRICT).
 *
 * A SOFT check for a friendlier message only. The database is authoritative: a
 * BEFORE DELETE trigger refuses to delete a room with positive stock. If a
 * count cannot be read (offline, error) it is reported as null and the caller
 * must still attempt the delete and show whatever the database says.
 */
export async function checkRoomDeletable(
  shopId: string,
  roomId: string,
): Promise<{ stockLines: number | null; defaultFor: number | null }> {
  const supabase = createClient();
  const [levels, defaults] = await Promise.all([
    supabase
      .from("inventory_levels")
      .select("id", { count: "exact", head: true })
      .eq("shop_id", shopId)
      .eq("room_id", roomId)
      .gt("quantity", 0),
    supabase
      .from("products")
      .select("id", { count: "exact", head: true })
      .eq("shop_id", shopId)
      .eq("room_id", roomId),
  ]);
  return {
    stockLines: levels.error ? null : (levels.count ?? 0),
    defaultFor: defaults.error ? null : (defaults.count ?? 0),
  };
}

export function useDeleteRoom(shopId: string | null) {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({ roomId }: { roomId: string }) => {
      if (!shopId) throw new Error("No active shop");
      // .select() returns the rows that were really deleted: an RLS refusal or a
      // room that is already gone deletes 0 rows WITHOUT an error, and must not
      // be reported as a success.
      const { data, error } = await supabase
        .from("rooms")
        .delete()
        .eq("id", roomId)
        .eq("shop_id", shopId)
        .select("id");
      if (error) throw error;
      if (!data || data.length === 0) {
        throw new Error(
          "This location was not deleted. It may already be gone, or you may not be allowed to delete it.",
        );
      }
      const currentRooms = await getLocalRooms(shopId);
      await seedRooms(
        shopId,
        currentRooms.filter((r) => r.id !== roomId),
      );
    },
    onSuccess: () => {
      if (shopId) {
        qc.invalidateQueries({ queryKey: roomKeys.all(shopId) });
        qc.invalidateQueries({ queryKey: inventoryLevelKeys.all(shopId) });
        qc.invalidateQueries({ queryKey: productKeys.all(shopId) });
      }
    },
    onError: () => {
      // The list on screen may be stale (already deleted elsewhere): refresh it.
      if (shopId) qc.invalidateQueries({ queryKey: roomKeys.all(shopId) });
    },
  });
}
