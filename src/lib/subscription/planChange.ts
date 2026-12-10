/**
 * Decides what a SELF-SERVICE plan selection (the choose-plan screen) may do
 * to a subscription. Pure: no I/O, so every rule is unit-tested.
 *
 * Why it exists: choosePlan used to overwrite the subscription row
 * unconditionally and restart a trial every time, so a user could repeat it
 * forever for free Pro, or clobber an active paid subscription. Rules:
 *
 *   * admin-managed and free-override subscriptions are never touched;
 *   * a paid period still running (active or cancelled) is never touched
 *     here - changing it goes through billing;
 *   * a trial is granted ONCE: any sign of a prior trial or payment
 *     (trial_ends_at, trial_billing_initiated_at, current_period_end, an
 *     expired/active/cancelled status) means no new trial, only payment;
 *   * switching plan inside a trial that is still running keeps its end date
 *     (it never extends);
 *   * choosing the free plan keeps trial_ends_at, so "trial -> free -> trial"
 *     cannot be used to start over.
 */

export interface CurrentSubscription {
  id: string;
  status: "trial" | "active" | "expired" | "cancelled" | "free";
  plan_id: string;
  trial_ends_at: string | null;
  current_period_end: string | null;
  is_admin_override: boolean;
  trial_billing_initiated_at: string | null;
}

export interface PlanChangeRequest {
  sub: CurrentSubscription | null;
  targetPlanId: string;
  targetPlanName: string;
  /** price_kes === 0 */
  targetIsFree: boolean;
  trialEnabled: boolean;
  trialDays: number;
  /** Normalised 254XXXXXXXXX, or null. */
  billingPhone: string | null;
  billingCycle: "monthly" | "annual";
  now: Date;
}

export type PlanChangeDecision =
  | {
      kind: "deny";
      reason:
        | "no_subscription"
        | "managed"
        | "paid_active"
        | "payment_required";
      redirectTo: string;
    }
  | {
      kind: "apply";
      patch: Record<string, string | boolean | null>;
    };

const isFuture = (iso: string | null, now: Date) =>
  iso !== null && new Date(iso).getTime() > now.getTime();

export function decidePlanChange(req: PlanChangeRequest): PlanChangeDecision {
  const { sub, now } = req;
  if (!sub) {
    return {
      kind: "deny",
      reason: "no_subscription",
      redirectTo: "/dashboard",
    };
  }

  if (sub.is_admin_override || sub.status === "free") {
    return { kind: "deny", reason: "managed", redirectTo: "/dashboard" };
  }

  const paidPeriodRunning =
    (sub.status === "active" || sub.status === "cancelled") &&
    isFuture(sub.current_period_end, now);
  if (paidPeriodRunning) {
    return { kind: "deny", reason: "paid_active", redirectTo: "/billing" };
  }

  const base = {
    plan_id: req.targetPlanId,
    billing_cycle: req.billingCycle,
  };

  // Free plan: always allowed (it grants nothing). trial_ends_at is left
  // exactly as it is so the trial cannot be restarted afterwards.
  if (req.targetIsFree) {
    return {
      kind: "apply",
      patch: {
        ...base,
        status: "trial",
        billing_phone: null,
        auto_bill_at_end: false,
      },
    };
  }

  const trialRunning =
    sub.status === "trial" && isFuture(sub.trial_ends_at, now);
  const trialConsumed =
    sub.trial_ends_at !== null ||
    sub.trial_billing_initiated_at !== null ||
    sub.current_period_end !== null ||
    sub.status === "expired" ||
    sub.status === "active" ||
    sub.status === "cancelled";

  const trialBilling = {
    billing_phone: req.billingPhone,
    auto_bill_at_end: req.billingPhone !== null,
  };

  // Moving between paid plans inside a trial that is still running: no new
  // trial, no extension.
  if (trialRunning) {
    return {
      kind: "apply",
      patch: { ...base, status: "trial", ...trialBilling },
    };
  }

  // Trials switched off by the admin: the plan is chosen but nothing is
  // granted; the user pays from billing. (Unchanged behaviour.)
  if (!req.trialEnabled) {
    return {
      kind: "apply",
      patch: {
        ...base,
        status: "expired",
        billing_phone: null,
        auto_bill_at_end: false,
      },
    };
  }

  // First trial ever: allowed once.
  if (!trialConsumed) {
    return {
      kind: "apply",
      patch: {
        ...base,
        status: "trial",
        trial_ends_at: new Date(
          now.getTime() + req.trialDays * 86_400_000,
        ).toISOString(),
        ...trialBilling,
      },
    };
  }

  // Trial already used (or a paid period already existed): no free access,
  // and no write. Send the user to pay.
  return {
    kind: "deny",
    reason: "payment_required",
    redirectTo: `/billing?plan=${encodeURIComponent(req.targetPlanName)}`,
  };
}
