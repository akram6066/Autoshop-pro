import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/admin/db";
import { logEvent } from "@/lib/admin/logger";
import { isValidCallbackToken, parseStkCallback } from "@/lib/mpesa/callback";
import {
  SETTLED_OUTCOMES,
  verifyAndConfirmMpesaPayment,
} from "@/lib/mpesa/confirm";

// Daraja calls this URL after the customer confirms/declines payment on their
// phone. The [token] path segment is a shared secret: requests with a wrong
// token get a 404 before any parsing or database work.
//
// The callback is only a HINT that something happened. Before anything is
// activated, the payment is verified with Daraja itself (STK Push Query) and
// the result is applied by ONE database function that also checks the stored
// amount, phone and receipt (see lib/mpesa/confirm.ts). If Daraja cannot
// answer yet, nothing changes and the reconcile job settles the payment later.
//
// Logging rule: the token is part of the URL, so this file never logs the URL,
// the request headers or the raw body. Only fixed messages and our own ids.
//
// Daraja is always answered 200: it does not usefully retry, and the response
// must not reveal what we decided. Problems are recorded for an administrator.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;

  if (!isValidCallbackToken(token, process.env.MPESA_CALLBACK_SECRET)) {
    console.warn("[mpesa/callback] Invalid callback token");
    return new NextResponse(null, { status: 404 });
  }

  const accepted = () =>
    NextResponse.json({ ResultCode: 0, ResultDesc: "Accepted" });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ResultCode: 0 });
  }

  const parsed = parseStkCallback(body);
  if (!parsed.ok) {
    // e.g. a non-STK payload. Nothing to act on; do not echo it anywhere.
    console.warn(
      "[mpesa/callback] Ignored a callback with an unexpected shape",
    );
    return NextResponse.json({ ResultCode: 0 });
  }
  const cb = parsed.data;

  try {
    const result = await verifyAndConfirmMpesaPayment(adminDb(), cb);

    if (!result.ok) {
      await logEvent({
        category: "shop_management",
        level: "error",
        message: `RECONCILE REQUIRED: M-Pesa payment ${cb.checkoutRequestId} could not be confirmed (${result.reason})`,
        details: {
          checkoutRequestId: cb.checkoutRequestId,
          resultCode: cb.resultCode,
          reason: result.reason,
        },
      }).catch(console.error);
      return accepted();
    }

    const { outcome, paymentId, userId, reason, contradiction } = result.detail;

    if (contradiction) {
      // The callback and Daraja disagreed. Daraja was believed; someone may be
      // sending forged callbacks.
      await logEvent({
        category: "shop_management",
        level: "warning",
        message: `M-Pesa callback ${cb.checkoutRequestId} contradicted Daraja's own answer`,
        details: {
          checkoutRequestId: cb.checkoutRequestId,
          callbackResultCode: cb.resultCode,
          outcome,
        },
      }).catch(console.error);
    }

    if (
      outcome === "verification_pending" ||
      outcome === "verification_unavailable"
    ) {
      // Nothing was changed. The reconcile job asks Daraja again.
      await logEvent({
        category: "shop_management",
        level: "warning",
        message: `M-Pesa payment ${cb.checkoutRequestId} could not be verified yet (${outcome}); reconciliation will retry`,
        details: { checkoutRequestId: cb.checkoutRequestId, outcome, reason },
      }).catch(console.error);
    } else if (!SETTLED_OUTCOMES.includes(outcome)) {
      await logEvent({
        category: "shop_management",
        level: "error",
        message: `RECONCILE REQUIRED: M-Pesa callback ${cb.checkoutRequestId} was held (${outcome})`,
        details: {
          checkoutRequestId: cb.checkoutRequestId,
          outcome,
          paymentId,
          userId,
          // the receipt and amount help the administrator; the phone number
          // is deliberately left out
          receipt: cb.receipt,
          amountReceived: cb.amount,
        },
      }).catch(console.error);
    }
  } catch (err) {
    // Never log the error object: it can echo request data.
    console.error(
      "[mpesa/callback] unhandled error:",
      err instanceof Error ? err.name : "unknown",
    );
  }

  return accepted();
}
