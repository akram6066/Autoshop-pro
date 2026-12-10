import { adminDb } from "@/lib/admin/db";
import { logEvent } from "@/lib/admin/logger";
import type { JobDeps, JobResult } from "./types";

/** What prune_old_data() returns (migrations 042, 057, 20261126131000). */
export interface PruneSummary {
  audit_logs_deleted?: number;
  sync_queue_deleted?: number;
  invites_deleted?: number;
  /** Pending invites past expires_at marked 'expired' by this run (20261126131000). */
  invites_expired?: number;
  /**
   * Pending invites past expires_at that this run could NOT expire because the old
   * UNIQUE (shop_id, email, status) rule was still in force (migration 20261126134000 not
   * applied). They stay 'pending', are never counted in invites_expired, and are expired by
   * a later run once that migration is in place. Absent on databases without 20261126131000.
   */
  invites_expiry_skipped?: number;
  pruned_at?: string;
}

/**
 * Weekly: delete audit logs older than a year and synced queue rows / expired
 * invites older than 90 days, and mark pending invites past expires_at as expired
 * (housekeeping only: what an invitee sees is enforced by RLS, not by this job).
 *
 * Repeat safety: the DELETEs are by age and the invite sweep only touches rows that
 * are still 'pending' and past expires_at, so a second run changes nothing more.
 * Safe to run twice or concurrently.
 *
 * Skipped invitations (invites_expiry_skipped > 0) are reported with a WARNING log
 * even when every other count is zero: the run still succeeds (ok: true) because the
 * database function completed, but someone has to apply migration 20261126134000.
 */
export async function runPruneOldData(
  deps: JobDeps = {},
): Promise<JobResult<PruneSummary>> {
  const db = deps.db ?? adminDb();
  const log = deps.log ?? logEvent;

  const { data, error } = await db.rpc("prune_old_data");

  if (error) {
    await log({
      category: "shop_management",
      level: "error",
      message: "prune_old_data RPC failed",
      details: { error: error.message },
    }).catch(console.error);
    return { ok: false, error: error.message };
  }

  const result = (data ?? {}) as PruneSummary;
  const logs = result.audit_logs_deleted ?? 0;
  const queue = result.sync_queue_deleted ?? 0;
  const invites = result.invites_deleted ?? 0;
  const expired = result.invites_expired ?? 0;
  const skipped = result.invites_expiry_skipped ?? 0;
  // Any of the four counts is worth a line: a run that ONLY expired invitations
  // must still be visible, otherwise the sweep looks like it never ran.
  if (logs > 0 || queue > 0 || invites > 0 || expired > 0) {
    await log({
      category: "shop_management",
      level: "info",
      message:
        `Data pruned: ${logs} logs, ${queue} queue entries, ${invites} invites` +
        (expired > 0 ? `, ${expired} invites expired` : ""),
      details: { ...result },
    }).catch(console.error);
  }

  // Independent of the info line above: a run that skipped invitations is not "quiet",
  // whatever else it did. They are NOT counted as expired anywhere in this message.
  if (skipped > 0) {
    await log({
      category: "shop_management",
      level: "warning",
      message:
        `${skipped} pending invite(s) past expiry were NOT expired ` +
        `(old uniqueness rule still in force; apply migration 20261126134000)`,
      details: { ...result },
    }).catch(console.error);
  }

  return { ok: true, data: result };
}
