import { adminDb } from "@/lib/admin/db";
import { logEvent } from "@/lib/admin/logger";
import {
  SETTLED_OUTCOMES,
  settleMpesaPaymentByQuery,
  type ConfirmDeps,
} from "@/lib/mpesa/confirm";
import type { JobDeps, JobResult } from "./types";

export interface ReconcileDeps extends JobDeps, Pick<ConfirmDeps, "query"> {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** most payments to settle in one run (Daraja rate-limits queries) */
  limit?: number;
}

export interface ReconcileSummary {
  checked: number;
  activated: number;
  failed: number;
  /** Daraja says still processing */
  pending: number;
  /** Daraja could not be asked / gave no usable answer */
  unavailable: number;
  /** verified, but the stored data disagreed: needs an administrator */
  held: number;
  /** pushes that never got an answer and were expired locally */
  expired: number;
}

/** Wait this long after the push before asking: the customer needs time. */
const MIN_AGE_MINUTES = 3;
/** Do not ask again for the same payment more often than this. */
const RECHECK_MINUTES = 5;
/** Daraja is not asked about payments older than this. */
const MAX_AGE_DAYS = 3;
const UNRESOLVED_PUSH_MINUTES = 15;

/**
 * Settle payments that a callback did not settle: the callback never came, was
 * lost, or could not be verified yet. For each open payment with a stored
 * checkout id, Daraja is asked (STK Push Query) and its answer applied by the
 * same atomic database function the callback uses.
 *
 * Safe to run repeatedly and concurrently: the database function is
 * idempotent, an already-settled payment is a no-op, and nothing is ever
 * re-sent to the customer's phone (this job only QUERIES).
 *
 * Pushes that never produced a checkout id cannot be queried. Those are
 * expired locally after 15 minutes; a late, verified callback can still be
 * matched to them by amount and phone (see confirm_mpesa_payment).
 *
 * Needs the existing MPESA_* variables only (consumer key/secret, shortcode,
 * passkey, MPESA_ENVIRONMENT).
 */
export async function runReconcileMpesa(
  deps: ReconcileDeps = {},
): Promise<JobResult<ReconcileSummary>> {
  const db = deps.db ?? adminDb();
  const log = deps.log ?? logEvent;
  const now = deps.now ?? (() => new Date());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const limit = deps.limit ?? 25;

  const summary: ReconcileSummary = {
    checked: 0,
    activated: 0,
    failed: 0,
    pending: 0,
    unavailable: 0,
    held: 0,
    expired: 0,
  };

  // 1. Pushes with no answer and no callback become failed locally.
  const expiredRes = await db.rpc("expire_unresolved_mpesa_pushes", {
    p_user_id: null,
    p_minutes: UNRESOLVED_PUSH_MINUTES,
  });
  if (expiredRes.error) {
    // Not fatal (the settle step below still runs), but never silent: a missing function
    // here usually means migration 20261114150000 has not been applied to this database.
    await log({
      category: "shop_management",
      level: "warning",
      message:
        "expire_unresolved_mpesa_pushes failed; stuck pushes were not expired (is migration 20261114150000 applied?)",
      details: { error: expiredRes.error.message },
    }).catch(console.error);
  } else {
    summary.expired = Number(expiredRes.data ?? 0);
    if (summary.expired > 0) {
      await log({
        category: "shop_management",
        level: "warning",
        message: `${summary.expired} M-Pesa request(s) were never confirmed and were expired; if a customer says they paid, check Daraja manually`,
        details: { expired: summary.expired },
      }).catch(console.error);
    }
  }

  // 2. Open payments with a real checkout id, not asked about recently.
  const t = now().getTime();
  const olderThan = new Date(t - MIN_AGE_MINUTES * 60_000).toISOString();
  const newerThan = new Date(t - MAX_AGE_DAYS * 86_400_000).toISOString();
  const recheckBefore = new Date(t - RECHECK_MINUTES * 60_000).toISOString();

  const { data: rows, error } = await db
    .from("mpesa_payments")
    .select("id, checkout_request_id")
    .eq("status", "pending")
    .eq("push_state", "accepted")
    .lt("created_at", olderThan)
    .gt("created_at", newerThan)
    .or(`last_verify_at.is.null,last_verify_at.lt.${recheckBefore}`)
    .order("created_at", { ascending: true })
    .limit(limit);

  if (error) {
    console.error("[reconcile-mpesa] query failed:", error.message);
    return { ok: false, error: error.message };
  }

  for (const row of (rows ?? []) as Array<{
    id: string;
    checkout_request_id: string;
  }>) {
    summary.checked++;

    // Stamp first so an overlapping run skips this payment.
    await db
      .from("mpesa_payments")
      .update({ last_verify_at: now().toISOString() })
      .eq("id", row.id);

    const result = await settleMpesaPaymentByQuery(
      db,
      row.checkout_request_id,
      {
        query: deps.query,
        sleep,
      },
    );

    if (!result.ok) {
      summary.unavailable++;
      await log({
        category: "shop_management",
        level: "error",
        message: `RECONCILE REQUIRED: M-Pesa payment ${row.checkout_request_id} could not be settled (${result.reason})`,
        details: { paymentId: row.id, reason: result.reason },
      }).catch(console.error);
    } else {
      const { outcome, userId } = result.detail;
      if (outcome === "activated") summary.activated++;
      else if (outcome === "failed_recorded") summary.failed++;
      else if (outcome === "verification_pending") summary.pending++;
      else if (outcome === "verification_unavailable") summary.unavailable++;
      else if (!SETTLED_OUTCOMES.includes(outcome)) {
        summary.held++;
        await log({
          category: "shop_management",
          level: "error",
          message: `RECONCILE REQUIRED: verified M-Pesa payment ${row.checkout_request_id} was held (${outcome})`,
          details: { paymentId: row.id, outcome, userId },
        }).catch(console.error);
      }
    }

    // Daraja rate-limits queries; stay well under it.
    await sleep(400);
  }

  if (summary.activated > 0 || summary.failed > 0) {
    await log({
      category: "shop_management",
      level: "info",
      message: `M-Pesa reconciliation: ${summary.activated} activated, ${summary.failed} failed, ${summary.pending} still processing, ${summary.unavailable} unverifiable`,
      details: { ...summary },
    }).catch(console.error);
  }

  return { ok: true, data: summary };
}
