import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { adminDb } from "@/lib/admin/db";
import { logEvent } from "@/lib/admin/logger";
import { StkPushError, initiateStkPush, normalizePhone } from "@/lib/mpesa";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { randomUUID } from "crypto";
import { chargeKes } from "@/lib/subscription/pricing";

/** An unresolved push older than this no longer blocks a new one. */
const UNRESOLVED_PUSH_MINUTES = 15;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function POST(req: NextRequest) {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // 5 STK push attempts per user per 15 minutes — prevents phone harassment.
  const limited = await enforceRateLimit(
    req,
    { name: "mpesa-initiate", limit: 5, windowSec: 900, failSecure: true },
    user.id,
  );
  if (limited) return limited;

  const body = await req.json().catch(() => ({}));
  const phone = normalizePhone(body.phone ?? "");
  if (!phone) {
    return NextResponse.json(
      { error: "Invalid Kenyan phone number. Use format 07XX XXX XXX" },
      { status: 400 },
    );
  }

  // Validate requested plan (only pro or ultra_pro accepted)
  const requestedPlan: string = body.plan === "ultra_pro" ? "ultra_pro" : "pro";
  const billingCycle: string =
    body.billingCycle === "annual" ? "annual" : "monthly";

  const db = adminDb();

  // Get current subscription record (for subscription_id)
  const { data: sub } = await db
    .from("subscriptions")
    .select("id")
    .eq("user_id", user.id)
    .single();

  if (!sub)
    return NextResponse.json(
      { error: "Subscription not found" },
      { status: 404 },
    );

  // Fetch the target plan price from DB (source of truth — never trust client)
  const { data: plan } = await db
    .from("subscription_plans")
    .select("price_kes, annual_discount_pct, display_name, name")
    .eq("name", requestedPlan)
    .single();

  if (!plan?.price_kes)
    return NextResponse.json({ error: "Plan not found" }, { status: 400 });

  const isAnnual = billingCycle === "annual";
  const amountKes = chargeKes(
    plan.price_kes,
    plan.annual_discount_pct,
    billingCycle,
  );

  // An earlier push that never got an answer must not block this user forever:
  // expire the stale ones first (the database keeps at most ONE unresolved push
  // per user, which is what stops a retry from sending a second prompt).
  await db
    .rpc("expire_unresolved_mpesa_pushes", {
      p_user_id: user.id,
      p_minutes: UNRESOLVED_PUSH_MINUTES,
    })
    .then(
      () => undefined,
      () => undefined,
    );

  // ── Record the payment BEFORE the STK push. ─────────────────────────────────
  // push_state 'initiating' = "the request has not been answered yet". If the
  // insert fails we abort: no charge, no orphaned payment. The placeholder
  // checkout id is replaced by Daraja's real one once it answers; if that never
  // happens, a verified callback is still matched to this row by amount+phone.
  const placeholderId = randomUUID();
  const { data: inserted, error: insertError } = await db
    .from("mpesa_payments")
    .insert({
      user_id: user.id,
      subscription_id: sub.id,
      checkout_request_id: placeholderId,
      amount_kes: amountKes,
      phone_number: phone,
      status: "pending",
      push_state: "initiating",
      target_plan_name: requestedPlan,
      billing_cycle: billingCycle,
    })
    .select("id")
    .single();

  if (insertError || !inserted) {
    if (insertError?.code === "23505") {
      // uq_mpesa_one_unresolved_push_per_user: a push is already in flight.
      return NextResponse.json(
        {
          error:
            "A payment request is already in progress. Complete the M-Pesa prompt on your phone, or wait a few minutes before trying again.",
          code: "payment_in_progress",
        },
        { status: 409 },
      );
    }
    console.error(
      "[mpesa/initiate] payment record insert failed:",
      insertError?.code,
    );
    return NextResponse.json(
      { error: "Could not create payment record. Try again." },
      { status: 500 },
    );
  }
  const paymentId = inserted.id as string;

  // ── Ask Daraja to send the prompt. ──────────────────────────────────────────
  let result;
  try {
    result = await initiateStkPush({
      phone,
      amountKes: amountKes,
      accountRef: "Kazivida",
      description: `${plan.display_name} - ${isAnnual ? "annual" : "monthly"}`,
    });
  } catch (err: unknown) {
    const kind = err instanceof StkPushError ? err.kind : "ambiguous";

    if (kind === "rejected") {
      // Daraja refused (or we never sent it): no prompt exists. Safe to fail.
      await db
        .from("mpesa_payments")
        .update({
          status: "failed",
          push_state: "rejected",
          result_desc: "STK push rejected",
        })
        .eq("id", paymentId);
      // The provider's raw message can expose internals: log it, show a safe one.
      console.error("[subscription/initiate] STK push failed", err);
      return NextResponse.json(
        {
          error:
            "We could not send the M-Pesa prompt to your phone. Check the number and try again.",
        },
        { status: 502 },
      );
    }

    // AMBIGUOUS: no usable answer. Daraja may still have sent a prompt, so this
    // is NOT a failed payment. It stays pending, flagged, and is settled by a
    // verified callback, the reconcile job, or expiry.
    await db
      .from("mpesa_payments")
      .update({ push_state: "ambiguous", result_desc: "push unconfirmed" })
      .eq("id", paymentId);
    await logEvent({
      category: "shop_management",
      level: "warning",
      message: `M-Pesa request for payment ${paymentId} could not be confirmed (no usable answer); left pending`,
      details: { paymentId, userId: user.id },
    }).catch(console.error);
    return NextResponse.json(
      {
        code: "request_unconfirmed",
        message:
          "We could not confirm that the M-Pesa request was sent. If a prompt appears on your phone, approve it and your plan will activate automatically. Please wait a few minutes before trying again.",
      },
      { status: 202 },
    );
  }

  if (result.responseCode !== "0") {
    await db
      .from("mpesa_payments")
      .update({
        status: "failed",
        push_state: "rejected",
        result_desc: "Non-zero Daraja response code",
      })
      .eq("id", paymentId);

    return NextResponse.json(
      { error: "M-Pesa request failed. Try again." },
      { status: 502 },
    );
  }

  // ── Daraja accepted. Store the real ids so the callback can find the row. ───
  // Checked and retried: a silently lost update used to leave the payment
  // unmatchable. If it still fails the row stays 'initiating' and a verified
  // callback is matched to it by amount and phone.
  let persisted = false;
  for (let attempt = 0; attempt < 3 && !persisted; attempt++) {
    if (attempt > 0) await sleep(300 * attempt);
    const { data: updated, error: idError } = await db
      .from("mpesa_payments")
      .update({
        checkout_request_id: result.checkoutRequestId,
        merchant_request_id: result.merchantRequestId,
        push_state: "accepted",
      })
      .eq("id", paymentId)
      .select("id");
    persisted = !idError && (updated?.length ?? 0) === 1;
  }
  if (!persisted) {
    await logEvent({
      category: "shop_management",
      level: "error",
      message: `RECONCILE REQUIRED: M-Pesa push accepted for payment ${paymentId} but its checkout id could not be stored`,
      details: {
        paymentId,
        userId: user.id,
        checkoutRequestId: result.checkoutRequestId,
      },
    }).catch(console.error);
  }

  return NextResponse.json({
    checkoutRequestId: result.checkoutRequestId,
    message: result.customerMessage,
  });
}
