import { adminDb } from "@/lib/admin/db";

/** Event types written by application code (the database writes payment and expiry events itself). */
export type AppSubscriptionEventType =
  | "trial_started"
  | "cancelled"
  | "admin_override_granted"
  | "admin_override_revoked"
  | "admin_extended";

export interface SubscriptionSnapshot {
  id: string;
  status: string;
  plan_id: string;
}

/** The subscription as it is right now, to record "from" state before a change. */
export async function snapshotSubscription(
  userId: string,
): Promise<SubscriptionSnapshot | null> {
  const { data } = await adminDb()
    .from("subscriptions")
    .select("id, status, plan_id")
    .eq("user_id", userId)
    .maybeSingle();
  return (data as SubscriptionSnapshot | null) ?? null;
}

export interface RecordEventInput {
  userId: string;
  eventType: AppSubscriptionEventType;
  before: SubscriptionSnapshot | null;
  toStatus: string;
  toPlanId?: string | null;
  actorType: "user" | "admin" | "system";
  actorId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Appends one row to the immutable subscription ledger. Best effort by design:
 * the change it describes has already happened, so a ledger problem is logged
 * and never thrown (it must not break an admin action or a cancellation).
 */
export async function recordSubscriptionEvent(
  e: RecordEventInput,
): Promise<void> {
  try {
    const { error } = await adminDb()
      .from("subscription_events")
      .insert({
        account_ref: e.userId,
        user_id: e.userId,
        subscription_id: e.before?.id ?? null,
        event_type: e.eventType,
        from_status: e.before?.status ?? null,
        to_status: e.toStatus,
        from_plan_id: e.before?.plan_id ?? null,
        to_plan_id: e.toPlanId ?? e.before?.plan_id ?? null,
        actor_type: e.actorType,
        actor_id: e.actorId ?? null,
        metadata: (e.metadata ?? {}) as never,
      });
    if (error) {
      console.error("[subscription-ledger] write failed:", error.code);
    }
  } catch (err) {
    console.error(
      "[subscription-ledger] write failed:",
      err instanceof Error ? err.name : "unknown",
    );
  }
}
