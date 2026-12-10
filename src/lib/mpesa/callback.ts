import { createHash, timingSafeEqual } from "crypto";
import { z } from "zod";

/**
 * Parsing and trust checks for the Daraja STK callback. Pure: no database, no
 * HTTP framework. NOTHING parsed here is trusted for money decisions: the
 * database function compares amount and phone with the payment the server
 * stored when it started the STK push.
 */

const itemSchema = z.object({
  Name: z.string().max(100),
  Value: z.union([z.string().max(200), z.number()]).optional(),
});

const bodySchema = z.object({
  Body: z.object({
    stkCallback: z.object({
      CheckoutRequestID: z.string().min(1).max(100),
      ResultCode: z.union([z.number(), z.string().max(20)]),
      ResultDesc: z.string().max(1000).optional(),
      CallbackMetadata: z
        .object({ Item: z.array(itemSchema).max(50) })
        .optional(),
    }),
  }),
});

export interface ParsedCallback {
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  receipt: string | null;
  amount: number | null;
  phone: string | null;
}

export type ParseResult =
  | { ok: true; data: ParsedCallback }
  | { ok: false; reason: "malformed" };

function numberOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function parseStkCallback(body: unknown): ParseResult {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return { ok: false, reason: "malformed" };

  const cb = parsed.data.Body.stkCallback;
  const code = numberOrNull(cb.ResultCode);
  if (code === null || !Number.isInteger(code)) {
    return { ok: false, reason: "malformed" };
  }

  const items = cb.CallbackMetadata?.Item ?? [];
  const value = (name: string) => items.find((i) => i.Name === name)?.Value;

  const receiptRaw = value("MpesaReceiptNumber");
  const phoneRaw = value("PhoneNumber");

  return {
    ok: true,
    data: {
      checkoutRequestId: cb.CheckoutRequestID,
      resultCode: code,
      resultDesc: cb.ResultDesc ?? "",
      receipt:
        typeof receiptRaw === "string" && receiptRaw.trim() !== ""
          ? receiptRaw.trim()
          : null,
      amount: numberOrNull(value("Amount")),
      phone: phoneRaw === undefined ? null : String(phoneRaw),
    },
  };
}

/** Constant-time check of the secret carried in the callback URL path. */
export function isValidCallbackToken(
  token: string,
  expected: string | undefined,
): boolean {
  if (!expected) return false;
  const a = createHash("sha256").update(token).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
