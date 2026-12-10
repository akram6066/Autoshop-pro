/**
 * Re-applying unsynced local work on top of the server's per-room
 * inventory_levels (used by seedInventoryLevels in inventoryLevels.ts).
 *
 * Each replay function mutates `levels` (keyed by levelRowKey) for one queue
 * entry. Transfers and sales also return the room-level deltas they really
 * applied against this baseline, so a later discard restores exact balances
 * even if concurrent server activity clamped the deduction.
 */
import { levelRowKey, type OptimisticDelta } from "./levelKey";
import type { InventoryLevel, SyncCommand } from "@/types/app";

/** Room level rows by levelRowKey(room, product, variant). */
export type LevelMap = Map<string, InventoryLevel>;

type Row = Record<string, unknown>;

/** Movement types that take stock out (RECORD_INVENTORY_MOVEMENT). */
const OUTBOUND_MOVEMENT_TYPES = [
  "SALE",
  "SALE_VOID",
  "TRANSFER_OUT",
  "ADJUSTMENT_OUT",
  "DAMAGE",
  "LOSS",
];

function newLevelRow(
  key: string,
  shopId: string,
  roomId: string,
  productId: string,
  variantId: string | null,
  quantity: number,
  now: string,
): InventoryLevel {
  return {
    id: key,
    shop_id: shopId,
    room_id: roomId,
    product_id: productId,
    variant_id: variantId,
    quantity,
    min_stock: 0,
    updated_at: now,
  };
}

/** The server's levels as a map (negative quantities clamped to 0). */
export function levelMapFromServer(
  shopId: string,
  remoteLevels: Array<
    Pick<InventoryLevel, "product_id" | "variant_id" | "room_id" | "quantity">
  >,
  now: string,
): LevelMap {
  const levels: LevelMap = new Map();
  for (const l of remoteLevels) {
    const key = levelRowKey(l.room_id, l.product_id, l.variant_id);
    levels.set(
      key,
      newLevelRow(
        key,
        shopId,
        l.room_id,
        l.product_id,
        l.variant_id ?? null,
        Math.max(0, l.quantity),
        now,
      ),
    );
  }
  return levels;
}

/** The entry's recorded deltas that are NOT room levels (product / variant). */
function nonLevelDeltas(cmd: SyncCommand): OptimisticDelta[] {
  return Array.isArray(cmd.payload?.__appliedDeltas)
    ? (cmd.payload.__appliedDeltas as OptimisticDelta[]).filter(
        (d) => d.kind !== "level",
      )
    : [];
}

/**
 * TRANSFER_STOCK: deduct from the source room (clamped at its current
 * level) and, for a same-shop transfer, add to the destination room.
 * Returns the entry's new __appliedDeltas, or null if the payload is unusable.
 */
export function replayTransfer(
  levels: LevelMap,
  cmd: SyncCommand,
  shopId: string,
  now: string,
): OptimisticDelta[] | null {
  const transfer = cmd.payload?.transfer as Row | undefined;
  const sourceProductId = transfer?.sourceProductId as string | undefined;
  const variantId = (transfer?.variantId as string | null | undefined) ?? null;
  const fromRoomId = transfer?.fromRoomId as string | null | undefined;
  const destShopId = transfer?.destShopId as string | undefined;
  const destRoomId = transfer?.destRoomId as string | undefined;
  const qty = transfer?.quantity as number | undefined;

  if (!sourceProductId || !fromRoomId || !qty || qty <= 0) return null;

  const nextApplied = nonLevelDeltas(cmd);

  const srcKey = levelRowKey(fromRoomId, sourceProductId, variantId);
  const srcRow = levels.get(srcKey);
  const srcBefore = srcRow?.quantity ?? 0;
  const deducted = Math.min(srcBefore, qty);
  if (srcRow) {
    srcRow.quantity = srcBefore - deducted;
  }
  if (deducted > 0) {
    nextApplied.push({
      kind: "level",
      shopId,
      roomId: fromRoomId,
      productId: sourceProductId,
      variantId,
      delta: -deducted,
    });
  }

  if (destShopId === shopId && destRoomId) {
    const dstKey = levelRowKey(destRoomId, sourceProductId, variantId);
    const dstRow = levels.get(dstKey);
    if (dstRow) {
      dstRow.quantity += qty;
    } else {
      levels.set(
        dstKey,
        newLevelRow(
          dstKey,
          shopId,
          destRoomId,
          sourceProductId,
          variantId,
          qty,
          now,
        ),
      );
    }
    nextApplied.push({
      kind: "level",
      shopId,
      roomId: destRoomId,
      productId: sourceProductId,
      variantId,
      delta: qty,
    });
  }

  return nextApplied;
}

/**
 * RECORD_SALE: deduct each room-specific line from its room (clamped).
 * Returns the entry's new __appliedDeltas, or null if it has no items array.
 */
export function replaySale(
  levels: LevelMap,
  cmd: SyncCommand,
  shopId: string,
): OptimisticDelta[] | null {
  const items = cmd.payload?.items as Row[] | undefined;
  if (!Array.isArray(items)) return null;

  const levelDeltas: OptimisticDelta[] = [];
  for (const item of items) {
    const roomId = item.room_id as string | null | undefined;
    const productId = item.product_id as string | undefined;
    const variantId = (item.variant_id as string | null | undefined) ?? null;
    const qty = item.quantity as number | undefined;
    if (!roomId || !productId || !qty || qty <= 0) continue;

    const key = levelRowKey(roomId, productId, variantId);
    const row = levels.get(key);
    const before = row?.quantity ?? 0;
    const deducted = Math.min(before, qty);
    if (row) {
      row.quantity = before - deducted;
    }
    if (deducted > 0) {
      levelDeltas.push({
        kind: "level",
        shopId,
        roomId,
        productId,
        variantId,
        delta: -deducted,
      });
    }
  }

  return [...nonLevelDeltas(cmd), ...levelDeltas];
}

/**
 * Signed stock change of one movement: negative for the types that take stock
 * out, positive for every other type, 0 for a missing / non-positive / non-integer quantity.
 * The ONE place that decides the direction, shared by the offline hook (what it
 * applies locally), the level replay and the pending deductions.
 */
export function signedMovementQuantity(
  movementType: string | undefined,
  quantity: unknown,
): number {
  // The quantity is a positive MAGNITUDE; the direction comes only from the type.
  // A negative, zero, fractional or non-numeric quantity is "nothing": the server
  // refuses it (20261204110000), so applying Math.abs() here would move local stock
  // by an amount the server never will.
  const qty = Number(quantity ?? 0);
  if (!Number.isInteger(qty) || qty <= 0) return 0; // also rejects NaN / Infinity
  return OUTBOUND_MOVEMENT_TYPES.includes(
    String(movementType ?? "").toUpperCase(),
  )
    ? -qty
    : qty;
}

/** Signed stock change of a movement entry (0 = nothing to apply). */
export function movementDelta(
  cmd: SyncCommand,
  movement: Row | undefined,
): number {
  if (cmd.command === "RECORD_STOCK_MOVEMENT") {
    const moveType = movement?.type as string | undefined;
    const delta = Number(movement?.delta ?? 0);
    return delta > 0 ? (moveType === "OUT" ? -delta : delta) : 0;
  }
  return signedMovementQuantity(
    movement?.movement_type as string | undefined,
    movement?.quantity,
  );
}

/**
 * RECORD_STOCK_MOVEMENT / RECORD_INVENTORY_MOVEMENT: apply the movement to
 * its room. Stock in creates the row if needed; stock out never goes below 0.
 *
 * The room is the movement's own location_id, or (for a movement queued with no
 * location, which the server resolves itself) the room the offline hook resolved
 * locally and recorded as __localRoomId.
 *
 * Returns the entry's new __appliedDeltas (its recorded product / size deltas
 * plus the room delta REALLY applied against this baseline, clamped like the
 * row), or null when nothing was applied. Only RECORD_INVENTORY_MOVEMENT stores
 * it (seedInventoryLevels); the legacy movement keeps its recorded deltas.
 */
export function replayMovement(
  levels: LevelMap,
  cmd: SyncCommand,
  shopId: string,
  now: string,
): OptimisticDelta[] | null {
  const movement = cmd.payload?.movement as Row | undefined;
  const roomId =
    (movement?.location_id as string | null | undefined) ||
    (cmd.payload?.__localRoomId as string | null | undefined) ||
    null;
  const productId = movement?.product_id as string | undefined;
  const variantId = (movement?.variant_id as string | null | undefined) ?? null;
  if (!roomId || !productId) return null;

  const signedDelta = movementDelta(cmd, movement);
  if (signedDelta === 0) return null;

  const key = levelRowKey(roomId, productId, variantId);
  const row = levels.get(key);
  let applied = signedDelta;
  if (signedDelta > 0) {
    if (row) {
      row.quantity += signedDelta;
    } else {
      levels.set(
        key,
        newLevelRow(
          key,
          shopId,
          roomId,
          productId,
          variantId,
          signedDelta,
          now,
        ),
      );
    }
  } else if (row) {
    applied = Math.max(signedDelta, -row.quantity);
    row.quantity = Math.max(0, row.quantity + signedDelta);
  } else {
    applied = 0; // nothing to take out of a room that holds none
  }

  return [
    ...nonLevelDeltas(cmd),
    ...(applied !== 0
      ? [
          {
            kind: "level" as const,
            shopId,
            roomId,
            productId,
            variantId,
            delta: applied,
          },
        ]
      : []),
  ];
}
