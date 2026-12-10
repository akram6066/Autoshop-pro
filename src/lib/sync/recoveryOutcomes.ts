/**
 * How a recovery entry's server outcome is written back, together with the
 * ORIGINAL quarantined entry it belongs to. Every write that touches both rows
 * is ONE Dexie transaction on sync_queue, so the pair can never disagree:
 *
 *   completeRecovery        success  -> recovery entry synced, original completed
 *   applyRecoveryFailure    a per-command failure result
 *   failRecoveryEntry       whole-batch refusal / exhausted retries
 *   reconcileRecoveries     repair a pair left apart by a crash or a closed tab
 *
 * Failures are classified by the server's STABLE code (see
 * RECOVERY_ERROR_CODES in recoveryProtocol.ts), never by message wording. The
 * message heuristics below run ONLY for a result that carries no code at all
 * (an older server), and only ever make the outcome more conservative.
 *
 * The ORIGINAL entry keeps every quarantine marker and its payload untouched:
 * only its `recovery` info (and, on success, recovered_at / recovered_by) is
 * written, so it can never be promoted into a sendable entry.
 *
 * Imports only the database and the pure protocol (no flush code), so
 * flushResults.ts can depend on it without a cycle.
 *
 * Local (single-device) protection only: the cross-device duplicate guard is
 * the server's creator-scoped idempotency (a second owner gets a conflict).
 */
import { getDb } from "@/lib/db/instance";
import type { RecoveryInfo, RecoveryState, SyncCommand } from "@/types/app";
import {
  isDeterministicBusinessError,
  isTransientCommandError,
} from "@/lib/sync/syncProtocol";
import {
  PERMANENT_RECOVERY_CODES,
  RECOVERY_CONFLICT_MESSAGE,
  RECOVERY_ERROR_CODES,
  RECOVERY_MISMATCH_MESSAGE,
  isRecoveryConflict,
  isRecoveryEntry,
} from "@/lib/sync/recoveryProtocol";

/** One per-command result from /api/sync (same shape as flushResults.SyncResult). */
interface Result {
  id: string;
  success: boolean;
  error?: string;
  transient?: boolean;
  code?: string;
}

/**
 * A business rejection that will not change by itself, judged from MESSAGE
 * text. Used only when the server sent no code. Beyond the shared client
 * pattern it also covers the server's friendly stock message ("Not enough
 * stock for this sale"), which that pattern misses.
 */
const isPermanentRejectionText = (error?: string): boolean =>
  isDeterministicBusinessError(error) || /not enough stock/i.test(error ?? "");

function withState(
  info: RecoveryInfo,
  state: RecoveryState,
  error?: string,
  code?: string,
): RecoveryInfo {
  const next: RecoveryInfo = { ...info, state };
  if (error !== undefined) next.error = error;
  else delete next.error;
  if (code !== undefined) next.code = code;
  else delete next.code;
  return next;
}

// ─── Success ──────────────────────────────────────────────────────────────────

/** The recovery entry was accepted: finish BOTH rows atomically. */
export async function completeRecovery(recovery: SyncCommand): Promise<void> {
  const db = getDb();
  await db.transaction("rw", db.sync_queue, async () => {
    await db.sync_queue.update(recovery.id, { status: "synced", error: null });
    const originalId = recovery.recovered_from;
    const original = originalId
      ? await db.sync_queue.get(originalId)
      : undefined;
    if (!original || original.recovered_at) return;
    await db.sync_queue.update(original.id, {
      recovery: withState(
        original.recovery ?? {
          state: "in_progress",
          entry_id: recovery.id,
          approved_by: recovery.recovery_approved_by ?? "",
          approved_at: recovery.recovery_approved_at ?? "",
          approvals: 1,
        },
        "completed",
      ),
      recovered_at: new Date().toISOString(),
      recovered_by: recovery.recovery_approved_by ?? recovery.user_id ?? "",
    });
  });
}

// ─── Failure ──────────────────────────────────────────────────────────────────

/**
 * Mark the recovery entry FAILED and set the original's state, in one
 * transaction. `state` decides what the owner may do next:
 *   conflict  TERMINAL            blocked   re-approval after confirmation
 *   mismatch  TERMINAL            retryable re-approval
 * The stable `code` is stored on BOTH rows so the state can always be
 * re-derived from it (see reconcileRecoveries), never from `message`.
 */
export async function failRecoveryEntry(
  recovery: SyncCommand,
  state: Extract<
    RecoveryState,
    "conflict" | "mismatch" | "blocked" | "retryable"
  >,
  message: string,
  code?: string,
): Promise<void> {
  const db = getDb();
  await db.transaction("rw", db.sync_queue, async () => {
    const current = await db.sync_queue.get(recovery.id);
    if (!current || current.status === "synced") return;
    await db.sync_queue.update(recovery.id, {
      attempts: (current.attempts || 0) + 1,
      status: "failed",
      error: message,
      ...(code ? { recovery_failure_code: code } : {}),
    });
    const original = recovery.recovered_from
      ? await db.sync_queue.get(recovery.recovered_from)
      : undefined;
    if (!original || original.recovered_at || !original.recovery) return;
    await db.sync_queue.update(original.id, {
      recovery: withState(original.recovery, state, message, code),
    });
  });
}

/**
 * Apply one per-command failure result to a RECOVERY entry. In this order:
 *
 *   owner_mismatch              hold (waiting for the approving owner)
 *   idempotency_conflict        TERMINAL: another creator / shop owns the id.
 *                               No retry, no re-approval, no replacement id.
 *   transient                   stays pending, no attempt used
 *   duplicate_key, rejected,    PERMANENT: blocked. An owner may re-approve
 *   not_authorized, recovery_*  only after confirming the cause is fixed.
 *   no / unknown code           message heuristics (older server): a
 *                               "Sync conflict:" prefix is terminal, a
 *                               business rejection is blocked, a transient
 *                               message waits, anything else uses attempts and
 *                               ends retryable
 */
export async function applyRecoveryFailure(
  recovery: SyncCommand,
  res: Result,
  maxAttempts: number,
): Promise<void> {
  const db = getDb();

  if (res.code === "owner_mismatch") {
    await db.sync_queue.update(recovery.id, {
      status: "pending",
      error: "Waiting for the owner who approved this recovery to sign in",
    });
    return;
  }

  // 1. Terminal: the database proved the id belongs to someone else. By code;
  //    the message prefix counts only when there is no code at all.
  if (
    res.code === RECOVERY_ERROR_CODES.conflict ||
    (res.code === undefined && isRecoveryConflict(res.error))
  ) {
    await failRecoveryEntry(
      recovery,
      "conflict",
      RECOVERY_CONFLICT_MESSAGE,
      RECOVERY_ERROR_CODES.conflict,
    );
    return;
  }

  // 1b. Terminal: the server holds a DIFFERENT operation under this id (same creator).
  //     Re-sending the same payload can only give the same answer. Its OWN state (not the
  //     other-owner "conflict"), and the SERVER's message is kept: it says what happened.
  if (res.code === RECOVERY_ERROR_CODES.mismatch) {
    await failRecoveryEntry(
      recovery,
      "mismatch",
      res.error || RECOVERY_MISMATCH_MESSAGE,
      RECOVERY_ERROR_CODES.mismatch,
    );
    return;
  }

  // 2. Infrastructure failure: wait, no attempt used.
  if (res.transient === true) {
    await db.sync_queue.update(recovery.id, {
      status: "pending",
      error: res.error || "Temporary server error; will retry",
    });
    return;
  }

  // 3. A stable permanent code: blocked until an owner confirms the cause.
  if (res.code !== undefined && PERMANENT_RECOVERY_CODES.includes(res.code)) {
    await failRecoveryEntry(
      recovery,
      "blocked",
      res.error || "The server refused this operation.",
      res.code,
    );
    return;
  }

  // 4. No (or an unknown) code: message heuristics, most conservative first.
  if (isPermanentRejectionText(res.error)) {
    await failRecoveryEntry(
      recovery,
      "blocked",
      res.error || "The server refused this operation.",
      res.code ?? RECOVERY_ERROR_CODES.rejected,
    );
    return;
  }
  if (isTransientCommandError(res.error)) {
    await db.sync_queue.update(recovery.id, {
      status: "pending",
      error: res.error || "Temporary server error; will retry",
    });
    return;
  }

  const attempts = (recovery.attempts || 0) + 1;
  if (attempts >= maxAttempts) {
    await failRecoveryEntry(
      recovery,
      "retryable",
      res.error || "Unknown server error",
      "exhausted",
    );
    return;
  }
  await db.sync_queue.update(recovery.id, {
    attempts,
    status: "pending",
    error: res.error || "Unknown server error",
  });
}

// ─── Repair ───────────────────────────────────────────────────────────────────

/** The original's state for a FAILED recovery entry, from its stable code. */
function stateFromFailure(
  r: SyncCommand,
): Extract<RecoveryState, "conflict" | "mismatch" | "blocked" | "retryable"> {
  const code = r.recovery_failure_code;
  if (code === RECOVERY_ERROR_CODES.conflict) return "conflict";
  if (code === RECOVERY_ERROR_CODES.mismatch) return "mismatch";
  if (code !== undefined && PERMANENT_RECOVERY_CODES.includes(code)) {
    return "blocked";
  }
  if (code === "not_a_member") return "blocked";
  if (code === "exhausted") return "retryable";
  // A row written without a code (older data): judge by message, conservatively.
  if (
    isRecoveryConflict(r.error ?? undefined) ||
    r.error === RECOVERY_CONFLICT_MESSAGE
  ) {
    return "conflict";
  }
  return isPermanentRejectionText(r.error ?? undefined)
    ? "blocked"
    : "retryable";
}

/**
 * Bring originals and their recovery entries back in step after a crash or a
 * tab closed between the two writes (normally they are one transaction, so
 * this only repairs data written by older code or edited by hand):
 *   * a recovery entry that SYNCED completes its original;
 *   * a recovery entry that FAILED while its original still says in_progress
 *     sets the original from the entry's stable failure code;
 *   * an original that says in_progress but whose recovery entry is gone
 *     becomes retryable (explicit re-approval).
 */
export async function reconcileRecoveries(shopId: string): Promise<void> {
  const db = getDb();
  // Originals are always status "quarantined" (an indexed status, a small
  // set), so the shop's whole queue - including 90 days of synced rows - is
  // never scanned on the 30-second flush loop.
  const held = await db.sync_queue
    .where("[shop_id+status]")
    .equals([shopId, "quarantined"])
    .toArray();

  for (const o of held) {
    if (o.recovery?.state !== "in_progress" || o.recovered_at) continue;
    const r = await db.sync_queue.get(o.recovery.entry_id);
    if (!r || !isRecoveryEntry(r)) {
      await db.sync_queue.update(o.id, {
        recovery: withState(
          o.recovery,
          "retryable",
          "The recovery entry is missing.",
          "missing_entry",
        ),
      });
    } else if (r.status === "synced") {
      await completeRecovery(r);
    } else if (r.status === "failed") {
      const state = stateFromFailure(r);
      await db.sync_queue.update(o.id, {
        recovery: withState(
          o.recovery,
          state,
          r.error ?? undefined,
          r.recovery_failure_code,
        ),
      });
    }
  }
}
