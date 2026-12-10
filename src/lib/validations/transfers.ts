import { z } from "zod";
import { pgUuid } from "./uuid";

/** Maximum length of the free-text reason; mirrors the DB CHECK constraint. */
export const TRANSFER_REASON_MAX_LENGTH = 500;

/**
 * One stock transfer. `transferId` is generated on the client and doubles as
 * the idempotency key: replaying the same id on the server is a safe no-op.
 *
 * `fromRoomId` null/undefined => the product's primary location.
 * Same shop + different location => location→location move.
 * Different shop => shop→shop transfer.
 */
export const transferStockSchema = z.object({
  transferId: pgUuid(),
  sourceProductId: pgUuid(),
  variantId: pgUuid().nullish(),
  fromRoomId: pgUuid().nullish(),
  destShopId: pgUuid(),
  destRoomId: pgUuid(),
  quantity: z
    .number()
    .int("Quantity must be a whole number")
    .positive("Quantity must be greater than 0"),
  reason: z
    .string()
    .trim()
    .max(
      TRANSFER_REASON_MAX_LENGTH,
      `Reason must be at most ${TRANSFER_REASON_MAX_LENGTH} characters`,
    )
    .nullish(),
  transferDate: z.string().datetime().nullish(),
});

export type TransferStockInput = z.infer<typeof transferStockSchema>;

/** Shape of the offline-queue payload for the TRANSFER_STOCK command. */
export const transferStockPayloadSchema = z.object({
  transfer: transferStockSchema,
});

/** What `preview_stock_transfer` returns, validated instead of cast. */
export const transferPreviewSchema = z.object({
  available: z.number().int().nonnegative(),
  dest_available: z.number().int().nonnegative().optional().default(0),
  same_shop: z.boolean(),
  same_location: z.boolean(),
  dest_product_exists: z.boolean(),
  dest_variant_exists: z.boolean(),
  dest_structure_conflict: z.boolean(),
  dest_room_sku_exists: z.boolean().optional().default(false),
  dest_room_sku_product_name: z.string().nullable().optional().default(null),
});

export type TransferPreview = z.infer<typeof transferPreviewSchema>;

/** Maps validated camelCase input onto the transfer_stock RPC arguments. */
export function toTransferRpcArgs(input: TransferStockInput) {
  return {
    p_transfer_id: input.transferId,
    p_source_product_id: input.sourceProductId,
    p_variant_id: input.variantId ?? null,
    p_from_room_id: input.fromRoomId ?? null,
    p_dest_shop_id: input.destShopId,
    p_dest_room_id: input.destRoomId,
    p_quantity: input.quantity,
    p_reason: input.reason ?? null,
    p_transfer_date: input.transferDate ?? null,
  };
}

/** Formats a Date as local `YYYY-MM-DDTHH:mm` for `<input type="datetime-local" />`. */
export function toLocalDateTimeInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Resolves the ISO timestamp sent as `transferDate`:
 * - Unedited modal field => exact `now.toISOString()` at submission time.
 * - Edited `datetime-local` field => parsed in local time (`YYYY-MM-DDTHH:mm`),
 *   nudging exact `00:00:00.000Z` by 1ms so intentional edits are never
 *   confused with legacy date-only `00:00:00.000Z` rows.
 */
export function resolveTransferTimestamp(
  inputValue: string,
  isEdited: boolean,
  now: Date = new Date(),
): string {
  if (!isEdited) {
    return now.toISOString();
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    inputValue.trim(),
  );
  let resolved: Date;
  if (match) {
    const [, y, mo, d, h, mi, s] = match;
    resolved = new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      s ? Number(s) : 0,
      0,
    );
  } else {
    resolved = new Date(inputValue);
  }

  if (Number.isNaN(resolved.getTime())) {
    return now.toISOString();
  }

  if (
    resolved.getUTCHours() === 0 &&
    resolved.getUTCMinutes() === 0 &&
    resolved.getUTCSeconds() === 0 &&
    resolved.getUTCMilliseconds() === 0
  ) {
    resolved = new Date(resolved.getTime() + 1);
  }

  return resolved.toISOString();
}
