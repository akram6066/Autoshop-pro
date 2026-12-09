import { randomUUID } from "crypto";
import { chargeKes } from "@/lib/subscription/pricing";
import { adminDb } from "@/lib/admin/db";
import { logEvent } from "@/lib/admin/logger";
import { StkPushError, initiateStkPush } from "@/lib/mpesa";
import type { JobDeps, JobResult } from "./types";

export interface TrialBillingDeps extends JobDeps {
  initiateStkPush?: typeof initiateStkPush;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface TrialBillingSummary {
  /** STK pushes accepted by Daraja. */
  initiated: number;
  /** Rows where billing could not be started (see the admin log). */
  failed: number;
  /** Rows another run had already claimed: no second request was sent. */
  skipped: number;
  /** Pushes with no usable answer: left pending, NOT counted as failed. */
  ambiguous: number;
}

type PlanRow = {
  name: string;
  display_name: string;
  price_kes: number;
  annual_discount_pct: number;
};
type DueRow = {
  id: string;
  user_id: string;
  billing_phone: string;
  billing_cycle: "monthly" | "annual";
  subscription_plans: PlanRow | PlanRow[];
};

const UNRESOLVED_PUSH_MINUTES = 15;

/**
 * Daily: charge (STK push) users whose paid-plan trial just ended and who left
 * a billing phone. The customer still confirms on their phone.
 *
 * DUPLICATE SAFETY. Two schedulers can fire this at once (vercel.json AND the
 * pg_cron/pg_net job in 20260606120000_portable_cron.sql both run at 06:00),
 * and a scheduler may deliver a run twice. A second STK push means a second
 * prompt on the customer's phone, so each subscription is CLAIMED before any
 * money request is made:
 *
 *   UPDATE subscriptions SET trial_billing_initiated_at = now
 *    WHERE id = $1 AND status = 'trial' AND trial_billing_initiated_at IS NULL
 *
 * In Postgres a concurrent UPDATE waits for the first and re-checks the WHERE
 * clause, so exactly one caller gets the row back and only that caller sends
 * the push.
 *
 * The pending payment row is written BEFORE the push with push_state
 * 'initiating'. The database allows at most one unresolved push per user, so a
 * user who already has a prompt in flight is skipped (and the claim released).
 *
 * WHAT A FAILURE MEANS. Only a push Daraja REFUSED is a failed payment. A
 * timeout, network error or unreadable answer is AMBIGUOUS: Daraja may have
 * sent a prompt. The payment then stays pending (push_state 'ambiguous') and is
 * settled by a verified callback or the reconcile job; it is never re-sent
 * automatically, because re-sending could prompt (and charge) twice.
 */
export async function runTrialBilling(
  deps: TrialBillingDeps = {},
): Promise<JobResult<TrialBillingSummary>> {
  const db = deps.db ?? adminDb();
  const log = deps.log ?? logEvent;
  const stkPush = deps.initiateStkPush ?? initiateStkPush;
  const now = deps.now ?? (() => new Date());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Pushes that never got an answer must not block users forever.
  await db
    .rpc("expire_unresolved_mpesa_pushes", {
      p_user_id: null,
      p_minutes: UNRESOLVED_PUSH_MINUTES,
    })
    .then(
      () => undefined,
      () => undefined,
    );

  // Subscriptions whose paid-plan trial just expired and were never billed
  const { data: rows, error } = await db
    .from("subscriptions")
    .select(
      `
      id, user_id, billing_phone, billing_cycle,
      subscription_plans!subscriptions_plan_id_fkey ( name, display_name, price_kes, annual_discount_pct )
    `,
    )
    .eq("status", "trial")
    .eq("auto_bill_at_end", true)
    .not("billing_phone", "is", null)
    .is("trial_billing_initiated_at", null)
    .lt("trial_ends_at", now().toISOString());

  if (error) {
    console.error("[trial-billing] DB query failed:", error);
    return { ok: false, error: error.message };
  }

  const summary: TrialBillingSummary = {
    initiated: 0,
    failed: 0,
    skipped: 0,
    ambiguous: 0,
  };
  if (!rows?.length) return { ok: true, data: summary };

  const fail = async (message: string, details: Record<string, unknown>) => {
    summary.failed++;
    await log({
      category: "shop_management",
      level: "error",
      message,
      details,
    }).catch(console.error);
  };

  for (const row of rows as DueRow[]) {
    const plan = Array.isArray(row.subscription_plans)
      ? row.subscription_plans[0]
      : row.subscription_plans;

    if (!plan || plan.price_kes <= 0) continue;

    const isAnnual = row.billing_cycle === "annual";
    const amountKes = chargeKes(
      plan.price_kes,
      plan.annual_discount_pct,
      row.billing_cycle,
    );

    // 1. CLAIM. Only the caller that flips the marker may send a request.
    const claimedAt = now().toISOString();
    const { data: claimed, error: claimError } = await db
      .from("subscriptions")
      .update({ trial_billing_initiated_at: claimedAt })
      .eq("id", row.id)
      .eq("status", "trial")
      .is("trial_billing_initiated_at", null)
      .select("id");

    if (claimError) {
      await fail(`Trial auto-billing could not claim subscription ${row.id}`, {
        subscriptionId: row.id,
        userId: row.user_id,
        error: claimError.message,
      });
      continue;
    }
    if (!claimed?.length) {
      summary.skipped++; // another run owns it
      continue;
    }

    const releaseClaim = () =>
      db
        .from("subscriptions")
        .update({ trial_billing_initiated_at: null })
        .eq("id", row.id)
        .eq("trial_billing_initiated_at", claimedAt);

    // 2. Record the pending payment BEFORE asking Daraja for money. The real
    //    checkout id replaces the placeholder once Daraja answers.
    const { data: inserted, error: insertError } = await db
      .from("mpesa_payments")
      .insert({
        user_id: row.user_id,
        subscription_id: row.id,
        checkout_request_id: randomUUID(),
        amount_kes: amountKes,
        phone_number: row.billing_phone,
        status: "pending",
        push_state: "initiating",
        target_plan_name: plan.name,
        billing_cycle: row.billing_cycle ?? "monthly",
      })
      .select("id")
      .single();

    if (insertError || !inserted) {
      // Nothing was sent, so it is safe to give the row back for the next run.
      await releaseClaim();
      if (insertError?.code === "23505") {
        // The user already has a push in flight: do not prompt them twice.
        summary.skipped++;
        continue;
      }
      await fail(
        `Trial auto-billing could not record the payment for subscription ${row.id}`,
        {
          subscriptionId: row.id,
          userId: row.user_id,
          error: insertError?.message ?? "no row returned",
        },
      );
      continue;
    }
    const paymentId = inserted.id as string;

    // 3. Ask Daraja. From here on the claim is final.
    let result: Awaited<ReturnType<typeof initiateStkPush>>;
    try {
      result = await stkPush({
        phone: row.billing_phone,
        amountKes,
        accountRef: "Kazivida",
        description: `${plan.display_name} - ${isAnnual ? "annual" : "monthly"} subscription`,
      });
    } catch (err) {
      const kind = err instanceof StkPushError ? err.kind : "ambiguous";
      console.error(
        `[trial-billing] STK push ${kind} for sub ${row.id}:`,
        err instanceof Error ? err.name : "error",
      );

      if (kind === "rejected") {
        await db
          .from("mpesa_payments")
          .update({
            status: "failed",
            push_state: "rejected",
            result_desc: "STK push rejected",
          })
          .eq("id", paymentId)
          .eq("status", "pending");
        await fail(
          `Trial auto-billing was refused for subscription ${row.id}`,
          {
            subscriptionId: row.id,
            userId: row.user_id,
          },
        );
        continue;
      }

      // Ambiguous: Daraja may have sent the prompt. Leave it pending, flagged.
      await db
        .from("mpesa_payments")
        .update({ push_state: "ambiguous", result_desc: "push unconfirmed" })
        .eq("id", paymentId)
        .eq("status", "pending");
      summary.ambiguous++;
      await log({
        category: "shop_management",
        level: "warning",
        message: `Trial auto-billing for subscription ${row.id} could not be confirmed; payment left pending`,
        details: { subscriptionId: row.id, userId: row.user_id, paymentId },
      }).catch(console.error);
      continue;
    }

    if (result.responseCode !== "0") {
      await db
        .from("mpesa_payments")
        .update({
          status: "failed",
          push_state: "rejected",
          result_desc: "Non-zero Daraja response code",
        })
        .eq("id", paymentId)
        .eq("status", "pending");
      await fail(
        `Trial auto-billing STK push failed for subscription ${row.id}`,
        {
          subscriptionId: row.id,
          userId: row.user_id,
          responseCode: result.responseCode,
        },
      );
      continue;
    }

    // 4. Daraja accepted: store its ids so the callback can find the row.
    //    Checked and retried. If it still fails the row stays 'initiating' and
    //    a verified callback is matched to it by amount and phone.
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
      await log({
        category: "shop_management",
        level: "error",
        message: `RECONCILE REQUIRED: STK push accepted for subscription ${row.id} but its checkout id could not be stored`,
        details: {
          subscriptionId: row.id,
          userId: row.user_id,
          paymentId,
          checkoutRequestId: result.checkoutRequestId,
        },
      }).catch(console.error);
    }
    summary.initiated++;
  }

  if (summary.initiated > 0 || summary.ambiguous > 0) {
    await log({
      category: "shop_management",
      level: "info",
      message: `Trial auto-billing: ${summary.initiated} STK push(es) initiated, ${summary.ambiguous} unconfirmed, ${summary.failed} failed`,
      details: { ...summary },
    }).catch(console.error);
  }

  return { ok: true, data: summary };
}
