"use client";

import {
  useMutation,
  useQueryClient,
  useInfiniteQuery,
} from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { getDb } from "@/lib/db/instance";
import { enqueue, notifyQueueChanged } from "@/lib/sync/queue";
import { levelRowKey, type OptimisticDelta } from "@/lib/db/levelKey";
import { signedMovementQuantity } from "@/lib/db/levelReplay";
import { productKeys } from "@/hooks/useProducts";
import { inventoryLevelKeys } from "@/hooks/useInventoryLevels";
import { normalizeError } from "@/lib/api/errors";
import { useAuthStore } from "@/stores/authStore";
import { canDo } from "@/lib/permissions";
import type { InventoryMovement } from "@/types/app";
import { withoutOtherUsersPendingMovements } from "@/lib/db/foreignUnsynced";
import type { MutationResult } from "@/types/mutations";
import type { Json } from "@/types/database";
import type {
  InventoryMovementsFilter,
  RecordInventoryMovementInput,
} from "@/lib/validations/movements";

export interface MovementContextOptions {
  roomMap?: Record<string, string>;
  teamMap?: Record<string, string>;
}

export const movementKeys = {
  all: (productId: string) => ["inventory-movements", productId] as const,
  filtered: (
    productId: string,
    filters?: InventoryMovementsFilter,
    shopId?: string | null,
  ) => ["inventory-movements", shopId ?? "all", productId, filters] as const,
  timeline: (productId: string, shopId?: string | null) =>
    ["product-timeline", shopId ?? "all", productId] as const,
  audit: (productId: string) => ["product-audit", productId] as const,
};

/** The database's own limit (integer): a larger quantity is refused there. */
const MAX_MOVEMENT_QUANTITY = 2_147_483_647;

/**
 * A movement quantity the app will act on: a whole number, at least 1. Checked
 * BEFORE the request and before anything is written locally, so a bad value can
 * never change local stock or reach the queue (the database refuses it anyway,
 * but only after the local change was made).
 */
export function isValidMovementQuantity(quantity: unknown): quantity is number {
  return (
    typeof quantity === "number" &&
    Number.isSafeInteger(quantity) &&
    quantity >= 1 &&
    quantity <= MAX_MOVEMENT_QUANTITY
  );
}

/**
 * A queue entry or local ledger row that already carries this movement id or
 * idempotency key (any status). Read inside the same transaction that writes
 * the entry, so two simultaneous submissions (two taps, two tabs) can never
 * both pass: the second sees the first's entry.
 */
async function findExistingMovement(
  db: ReturnType<typeof getDb>,
  shopId: string,
  movementId: string,
  idempotencyKey: string,
): Promise<{ id: string; synced: boolean } | null> {
  const queued = (
    await db.sync_queue
      .where("shop_id")
      .equals(shopId)
      .filter((e) => {
        if (e.command !== "RECORD_INVENTORY_MOVEMENT") return false;
        const m = (e.payload as Record<string, unknown> | undefined)
          ?.movement as Record<string, unknown> | undefined;
        return m?.id === movementId || m?.idempotency_key === idempotencyKey;
      })
      .toArray()
  )[0];
  if (queued) {
    const m = (queued.payload as Record<string, unknown>).movement as Record<
      string,
      unknown
    >;
    return {
      id: (m?.id as string | undefined) ?? movementId,
      synced: queued.status === "synced",
    };
  }
  const ledger = await db.inventory_movements.get(movementId);
  if (ledger && ledger.shop_id === shopId) {
    return { id: movementId, synced: true };
  }
  return null;
}

function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /failed to fetch|networkerror|network request failed|load failed/i.test(
    message,
  );
}

/**
 * Fetch immutable inventory movements for a product with optional filters.
 * Uses cursor-based pagination (page offset/limit) and supports offline Dexie fallback.
 */
export function useInventoryMovements(
  productId: string,
  filters?: InventoryMovementsFilter,
  shopId?: string | null,
  options?: MovementContextOptions,
  limit: number = 50,
) {
  const supabase = createClient();

  return useInfiniteQuery({
    queryKey: movementKeys.filtered(productId, filters, shopId),
    initialPageParam: 0,
    getNextPageParam: (
      lastPage: InventoryMovement[],
      allPages: InventoryMovement[][],
    ) => {
      return lastPage.length === limit ? allPages.length * limit : undefined;
    },
    enabled: !!productId,
    queryFn: async ({ pageParam = 0 }): Promise<InventoryMovement[]> => {
      try {
        let query = supabase
          .from("inventory_movements")
          .select("*")
          .eq("product_id", productId)
          .order("created_at", { ascending: false })
          .range(pageParam, pageParam + limit - 1);

        if (shopId) {
          query = query.eq("shop_id", shopId);
        }

        if (filters?.movement_type && filters.movement_type !== "ALL") {
          query = query.eq("movement_type", filters.movement_type);
        }
        if (filters?.startDate) {
          query = query.gte("created_at", `${filters.startDate}T00:00:00.000Z`);
        }
        if (filters?.endDate) {
          query = query.lte("created_at", `${filters.endDate}T23:59:59.999Z`);
        }
        if (filters?.locationId) {
          query = query.or(
            `from_location_id.eq.${filters.locationId},to_location_id.eq.${filters.locationId}`,
          );
        }
        if (filters?.userId) {
          query = query.eq("performed_by", filters.userId);
        }

        const { data, error } = await query;
        if (error) throw error;

        const movements = (data ?? []) as InventoryMovement[];
        if (movements.length === 0) return [];

        const providedTeamMap = options?.teamMap;
        const providedRoomMap = options?.roomMap;

        let userMap = providedTeamMap
          ? new Map(Object.entries(providedTeamMap))
          : null;
        let roomMap = providedRoomMap
          ? new Map(Object.entries(providedRoomMap))
          : null;

        if (!userMap || !roomMap) {
          const userIds = [
            ...new Set(movements.map((m) => m.performed_by).filter(Boolean)),
          ] as string[];
          const locationIds = [
            ...new Set(
              movements
                .flatMap((m) => [m.from_location_id, m.to_location_id])
                .filter(Boolean),
            ),
          ] as string[];

          const [profilesRes, roomsRes] = await Promise.all([
            !userMap && userIds.length > 0
              ? supabase
                  .from("profiles")
                  .select("id, full_name")
                  .in("id", userIds)
              : { data: [] },
            !roomMap && locationIds.length > 0
              ? supabase.from("rooms").select("id, name").in("id", locationIds)
              : { data: [] },
          ]);

          if (!userMap) {
            userMap = new Map(
              (profilesRes.data ?? []).map((u) => [u.id, u.full_name]),
            );
          }
          if (!roomMap) {
            roomMap = new Map((roomsRes.data ?? []).map((r) => [r.id, r.name]));
          }
        }

        return movements.map((m) => ({
          ...m,
          performed_by_name: m.performed_by
            ? userMap?.get(m.performed_by) || "Staff"
            : undefined,
          from_location_name: m.from_location_id
            ? roomMap?.get(m.from_location_id)
            : undefined,
          to_location_name: m.to_location_id
            ? roomMap?.get(m.to_location_id)
            : undefined,
        }));
      } catch (err) {
        if (isNetworkFailure(err)) {
          const db = getDb();
          const localCollection = db.inventory_movements
            .where("product_id")
            .equals(productId);

          // Another user's unsynced offline movements are not shown to this user.
          const local = await withoutOtherUsersPendingMovements(
            await localCollection.toArray(),
          );

          const roomMap = options?.roomMap
            ? new Map(Object.entries(options.roomMap))
            : null;
          const teamMap = options?.teamMap
            ? new Map(Object.entries(options.teamMap))
            : null;

          // Note: Dexie fallback sorts and returns a slice matching the pagination
          return local
            .sort(
              (a, b) =>
                new Date(b.created_at).getTime() -
                new Date(a.created_at).getTime(),
            )
            .slice(pageParam, pageParam + limit)
            .map((m) => ({
              ...m,
              performed_by_name: m.performed_by
                ? teamMap?.get(m.performed_by) || "Staff"
                : undefined,
              from_location_name: m.from_location_id
                ? roomMap?.get(m.from_location_id)
                : undefined,
              to_location_name: m.to_location_id
                ? roomMap?.get(m.to_location_id)
                : undefined,
            })) as InventoryMovement[];
        }
        throw err;
      }
    },
    staleTime: 1000 * 30,
  });
}

const CORRECTION_TYPES = new Set<string>([
  "ADJUSTMENT_IN",
  "ADJUSTMENT_OUT",
  "DAMAGE",
  "LOSS",
  "FOUND",
]);

/** The member's stock-adjustment right in `shopId` (their role there; grants apply to the active shop). */
function mayAdjustStock(shopId: string): boolean {
  const st = useAuthStore.getState();
  const role = st.shops.find((x) => x.id === shopId)?.role ?? st.role;
  const perms = st.permissionsShopId === shopId ? st.permissions : null;
  return canDo(role, perms, "adjust_stock");
}

/**
 * Record a new inventory movement (Restock, Receive, Adjustment, Damage, Loss, Found, Return).
 */
export function useRecordInventoryMovement() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async (
      input: RecordInventoryMovementInput,
    ): Promise<MutationResult<{ movementId: string }>> => {
      if (!isValidMovementQuantity(input.quantity)) {
        return {
          status: "error",
          error: normalizeError(
            new Error("Quantity must be a whole number greater than zero."),
            "Invalid quantity",
          ),
        };
      }

      // Corrections need the stock-adjustment permission. Refuse here so nothing is queued or
      // changed locally for an action the server would refuse at sync (the server still enforces it).
      if (
        CORRECTION_TYPES.has(input.movement_type) &&
        !mayAdjustStock(input.shop_id)
      ) {
        return {
          status: "error",
          error: normalizeError(
            new Error("You do not have permission to adjust stock."),
            "Not allowed",
          ),
        };
      }

      const movementId = input.id || crypto.randomUUID();
      const idempotencyKey =
        input.idempotency_key || `adj_${crypto.randomUUID()}`;
      const payload = {
        ...input,
        id: movementId,
        idempotency_key: idempotencyKey,
      };

      const delta = signedMovementQuantity(input.movement_type, input.quantity);

      try {
        const { error } = await supabase.rpc("record_inventory_movement", {
          p_movement: payload as unknown as Json,
        });
        if (error) throw error;

        try {
          const db = getDb();
          await db.inventory_movements.put({
            id: movementId,
            shop_id: input.shop_id,
            product_id: input.product_id,
            variant_id: input.variant_id ?? null,
            movement_type: input.movement_type,
            quantity: delta,
            quantity_before: null,
            quantity_after: null,
            from_location_id: delta < 0 ? (input.location_id ?? null) : null,
            to_location_id: delta > 0 ? (input.location_id ?? null) : null,
            reference_id: input.reference_id ?? null,
            reference_type: input.reference_type ?? null,
            performed_by: null,
            created_at: new Date().toISOString(),
            reason: input.reason ?? null,
            metadata: input.metadata || {},
            idempotency_key: idempotencyKey,
          } as never);
        } catch {}

        return { status: "success", data: { movementId } };
      } catch (err) {
        if (!isNetworkFailure(err)) {
          return {
            status: "error",
            error: normalizeError(err, "Failed to record inventory movement"),
          };
        }

        try {
          // ONE local transaction: the queue entry, the size / product total, the
          // location level and the local ledger row are written together or not at
          // all, and the entry records exactly the deltas that were applied, so a
          // later reseed, restart or discard works from the same numbers.
          const db = getDb();
          const shopId = input.shop_id;
          const variantId = input.variant_id ?? null;
          let duplicate: { id: string; synced: boolean } | null = null;
          await db.transaction(
            "rw",
            [
              db.sync_queue,
              db.inventory_movements,
              db.inventory_levels,
              db.products,
              db.product_variants,
            ],
            async () => {
              // Same movement id or idempotency key already queued / recorded:
              // answer with the existing one and change nothing (the server
              // would apply it once, so the local view must too).
              duplicate = await findExistingMovement(
                db,
                shopId,
                movementId,
                idempotencyKey,
              );
              if (duplicate) return;

              const now = new Date().toISOString();
              const product = await db.products.get(input.product_id);
              const total = variantId
                ? await db.product_variants.get(variantId)
                : product;

              // Where the server will put it: the movement's location, else the
              // product's own room, else the item's only level (the same order the
              // server resolves it in). Only used for the LOCAL view.
              let roomId = input.location_id ?? product?.room_id ?? null;
              if (!roomId) {
                const own = (
                  await db.inventory_levels
                    .where("shop_id")
                    .equals(shopId)
                    .filter(
                      (l) =>
                        l.product_id === input.product_id &&
                        (l.variant_id ?? null) === variantId,
                    )
                    .toArray()
                ).map((l) => l.room_id);
                roomId = own.length === 1 ? own[0] : null;
              }

              const applied: OptimisticDelta[] = [];
              // Stock out never goes below 0 locally; the delta records what really moved.
              const clamp = (current: number) =>
                delta < 0 ? -Math.min(current, -delta) : delta;

              if (total) {
                const eff = clamp(total.quantity);
                if (eff !== 0) {
                  if (variantId) {
                    await db.product_variants.update(variantId, {
                      quantity: total.quantity + eff,
                    });
                    applied.push({ kind: "variant", variantId, delta: eff });
                  } else {
                    await db.products.update(input.product_id, {
                      quantity: total.quantity + eff,
                      updated_at: now,
                    });
                    applied.push({
                      kind: "product",
                      productId: input.product_id,
                      delta: eff,
                    });
                  }
                }
              }

              if (roomId) {
                const key = levelRowKey(roomId, input.product_id, variantId);
                const level = await db.inventory_levels.get(key);
                const eff = clamp(level?.quantity ?? 0);
                if (eff !== 0) {
                  if (level) {
                    await db.inventory_levels.update(key, {
                      quantity: level.quantity + eff,
                      updated_at: now,
                    });
                  } else {
                    await db.inventory_levels.put({
                      id: key,
                      shop_id: shopId,
                      room_id: roomId,
                      product_id: input.product_id,
                      variant_id: variantId,
                      quantity: eff,
                      min_stock: 0,
                      updated_at: now,
                    });
                  }
                  applied.push({
                    kind: "level",
                    shopId,
                    roomId,
                    productId: input.product_id,
                    variantId,
                    delta: eff,
                  });
                }
              }

              await enqueue(
                shopId,
                "RECORD_INVENTORY_MOVEMENT",
                {
                  movement: payload,
                  __localDeltaApplied: true,
                  __appliedDeltas: applied,
                  // The server resolves a missing location itself; this is only
                  // the room the LOCAL view used, so a reseed replays into it.
                  ...(!input.location_id && roomId
                    ? { __localRoomId: roomId }
                    : {}),
                },
                { triggerFlush: false },
              );

              await db.inventory_movements.put({
                id: movementId,
                shop_id: shopId,
                product_id: input.product_id,
                variant_id: variantId,
                movement_type: input.movement_type,
                quantity: delta,
                quantity_before: null,
                quantity_after: null,
                from_location_id:
                  delta < 0 ? (input.location_id ?? null) : null,
                to_location_id: delta > 0 ? (input.location_id ?? null) : null,
                reference_id: input.reference_id ?? null,
                reference_type: input.reference_type ?? null,
                performed_by: null,
                created_at: now,
                reason: input.reason ?? null,
                metadata: input.metadata || {},
                idempotency_key: idempotencyKey,
              } as never);
            },
          );
          if (duplicate) {
            const existing: { id: string; synced: boolean } = duplicate;
            return {
              status: existing.synced ? "success" : "offline",
              data: { movementId: existing.id },
            };
          }
          notifyQueueChanged(shopId);

          return { status: "offline", data: { movementId } };
        } catch (queueErr) {
          return {
            status: "error",
            error: normalizeError(queueErr, "Failed to save offline movement"),
          };
        }
      }
    },
    onSuccess: (result, variables) => {
      if (result.status !== "error") {
        qc.invalidateQueries({ queryKey: productKeys.all(variables.shop_id) });
        qc.invalidateQueries({
          queryKey: inventoryLevelKeys.all(variables.shop_id),
        });
        // The tracking tab's keys embed the shop id before the product id
        // (e.g. ["product-timeline", shopId, productId]), so a prefix key
        // built from the product id alone never matches them. Match on the
        // product id anywhere in the key instead.
        const productId = variables.product_id;
        qc.invalidateQueries({
          predicate: (query) => {
            const [root] = query.queryKey;
            return (
              (root === "inventory-movements" ||
                root === "product-timeline" ||
                root === "product-audit") &&
              query.queryKey.includes(productId)
            );
          },
        });
        qc.invalidateQueries({ queryKey: ["stock-ledger", variables.shop_id] });
      }
    },
  });
}

/**
 * Archive a product (soft-delete lifecycle event).
 */
export function useArchiveProduct() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      productId,
      reason,
    }: {
      shopId: string;
      productId: string;
      reason?: string;
    }): Promise<MutationResult<{ shopId: string }>> => {
      try {
        const { error } = await supabase.rpc("manage_product", {
          p_op: "ARCHIVE",
          p_product: { id: productId, shop_id: shopId, reason },
        });
        if (error) throw error;
        return { status: "success", data: { shopId } };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to archive product"),
        };
      }
    },
    onSuccess: (result, { shopId, productId }) => {
      if (result.status !== "error") {
        qc.setQueryData(
          ["dashboard-low-stock", shopId],
          (old?: Array<{ id: string }>) =>
            old ? old.filter((item) => item.id !== productId) : [],
        );
        qc.invalidateQueries({ queryKey: productKeys.all(shopId) });
        qc.invalidateQueries({ queryKey: movementKeys.audit(productId) });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
      }
    },
  });
}

/**
 * Restore an archived product.
 */
export function useRestoreProduct() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      productId,
    }: {
      shopId: string;
      productId: string;
    }): Promise<MutationResult<{ shopId: string }>> => {
      try {
        const { error } = await supabase.rpc("manage_product", {
          p_op: "RESTORE",
          p_product: { id: productId, shop_id: shopId },
        });
        if (error) throw error;
        return { status: "success", data: { shopId } };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to restore product"),
        };
      }
    },
    onSuccess: (result, { shopId, productId }) => {
      if (result.status !== "error") {
        qc.invalidateQueries({ queryKey: productKeys.all(shopId) });
        qc.invalidateQueries({ queryKey: movementKeys.audit(productId) });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
      }
    },
  });
}
