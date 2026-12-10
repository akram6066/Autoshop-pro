import { z } from "zod";
import { pgUuid } from "./uuid";

export const INVENTORY_MOVEMENT_TYPES = [
  "RECEIVE",
  "RESTOCK",
  "SALE",
  "SALE_VOID",
  "TRANSFER_OUT",
  "TRANSFER_IN",
  "RETURN",
  "ADJUSTMENT_IN",
  "ADJUSTMENT_OUT",
  "DAMAGE",
  "LOSS",
  "FOUND",
  "INITIAL_STOCK",
] as const;

export const inventoryMovementTypeSchema = z.enum(INVENTORY_MOVEMENT_TYPES);

/**
 * The movement types a CLIENT may create through record_inventory_movement.
 * Mirrors the database allow-list (20261130140000): the others are written by
 * the system (SALE / SALE_VOID by record_sale and void_sale, TRANSFER_OUT /
 * TRANSFER_IN by transfer_stock, INITIAL_STOCK by the product trigger) and the
 * database refuses them from a client. INVENTORY_MOVEMENT_TYPES stays the full
 * list because the ledger still DISPLAYS every type.
 */
export const RECORDABLE_MOVEMENT_TYPES = [
  "RECEIVE",
  "RESTOCK",
  "ADJUSTMENT_IN",
  "RETURN",
  "FOUND",
  "ADJUSTMENT_OUT",
  "DAMAGE",
  "LOSS",
] as const;

export type RecordableMovementType = (typeof RECORDABLE_MOVEMENT_TYPES)[number];

export const recordableMovementTypeSchema = z.enum(RECORDABLE_MOVEMENT_TYPES);

export function isRecordableMovementType(
  type: string | null | undefined,
): type is RecordableMovementType {
  return (RECORDABLE_MOVEMENT_TYPES as readonly string[]).includes(type ?? "");
}

export const recordInventoryMovementSchema = z.object({
  id: pgUuid().optional(),
  shop_id: pgUuid(),
  product_id: pgUuid(),
  variant_id: pgUuid().nullable().optional(),
  location_id: pgUuid().nullable().optional(),
  movement_type: recordableMovementTypeSchema,
  quantity: z
    .number()
    .int("Quantity must be an integer")
    .positive("Quantity must be greater than zero"),
  reason: z
    .string()
    .max(500, "Reason is too long (max 500 characters)")
    .optional(),
  reference_id: pgUuid().nullable().optional(),
  reference_type: z.string().max(50).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  idempotency_key: z.string().optional(),
});

export type RecordInventoryMovementInput = z.infer<
  typeof recordInventoryMovementSchema
>;

export const inventoryMovementsFilterSchema = z.object({
  movement_type: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  locationId: z.string().optional(),
  userId: z.string().optional(),
});

export type InventoryMovementsFilter = z.infer<
  typeof inventoryMovementsFilterSchema
>;
