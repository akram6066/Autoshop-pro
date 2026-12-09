import { adminDb } from "@/lib/admin/db";
import { logEvent } from "@/lib/admin/logger";
import type { JobDeps, JobResult } from "./types";

/**
 * Daily: expire subscriptions whose paid period or paid-plan trial has ended;
 * the database trigger then downgrades the owner's shops.
 *
 * Repeat safety: running it again finds nothing left to expire. It is a thin
 * wrapper over the expire_stale_subscriptions() function, so the guarantees
 * are the function's own (see the report notes about a narrow race with a
 * payment confirmed at the same moment; that lives in the function).
 */
export async function runExpireSubscriptions(
  deps: JobDeps = {},
): Promise<JobResult<{ expired: number }>> {
  const db = deps.db ?? adminDb();
  const log = deps.log ?? logEvent;

  const { data, error } = await db.rpc("expire_stale_subscriptions");

  if (error) {
    await log({
      category: "shop_management",
      level: "error",
      message: "expire_stale_subscriptions RPC failed",
      details: { error: error.message },
    }).catch(console.error);
    return { ok: false, error: error.message };
  }

  const expired = (data as number) ?? 0;
  if (expired > 0) {
    await log({
      category: "shop_management",
      level: "info",
      message: `Expired ${expired} stale subscription(s) and downgraded shops`,
      details: { count: expired },
    }).catch(console.error);
  }

  return { ok: true, data: { expired } };
}
