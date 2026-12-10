/**
 * Server side of the owner-reviewed recovery of quarantined offline operations
 * (client: src/lib/sync/recovery*.ts).
 *
 * A command that carries a `recovery` block is an owner's re-submission of an
 * operation a legacy client queued. The client UI is NOT trusted: everything
 * that matters is enforced here and in the database.
 *
 *   1. the caller must be the command's explicit owner (owner_user_id) - the
 *      legacy "ownerless" window never applies to a recovery;
 *   2. the caller must be an OWNER of the request shop, read from the
 *      shop_members row the route has already verified (never from the client);
 *   3. only the four commands with creator-scoped idempotency may be recovered;
 *   4. the operation must name THIS shop and carry well-formed ids;
 *   5. an audit row is written BEFORE the command runs. If it cannot be
 *      written the command is NOT run (transient: the client retries);
 *   6. the command then runs exactly like any other, as the approving owner:
 *      the RPCs attribute it to auth.uid() and their creator-scoped idempotency
 *      turns a second creator / second device into a "Sync conflict".
 *
 * log_audit_event (022_audit_and_monitoring.sql) only checks that the caller
 * is a MEMBER of the shop and accepts any event type, so an audit row is a
 * record, never proof of authorization: rule 2 is the control.
 *
 * (`_lib` is a Next.js private folder: never routed.)
 */
import type { AuthedContext } from "@/lib/api/with-auth";
import type { Json } from "@/types/database";
import {
  RECOVERY_ERROR_CODES,
  isRecoverableCommand,
  recoveryFacts,
} from "@/lib/sync/recoveryProtocol";
import {
  runSyncCommand,
  type SyncCommandInput,
  type SyncCommandResult,
} from "./runSyncCommand";

const AUDIT_TIMEOUT_MS = 10_000;

export const RECOVERY_AUDIT_EVENTS = {
  attempted: "LEGACY_QUEUE_RECOVERY_ATTEMPTED",
  completed: "LEGACY_QUEUE_RECOVERY_COMPLETED",
  failed: "LEGACY_QUEUE_RECOVERY_FAILED",
} as const;

export interface RecoveryContext extends AuthedContext {
  shopId: string;
  /** The caller's role in the request shop, from the verified membership row. */
  role: string;
}

/** Write one audit row; false if it could not be written (never throws). */
async function writeAudit(
  ctx: RecoveryContext,
  cmd: SyncCommandInput,
  eventType: string,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  try {
    const call = ctx.supabase.rpc("log_audit_event", {
      p_shop_id: ctx.shopId,
      p_event_type: eventType,
      p_entity_type: "sync_command",
      p_entity_id: cmd.id,
      // Ids and codes only: never the operation's content.
      p_payload: {
        command: cmd.command,
        operation_id: cmd.id,
        approved_by: ctx.user.id,
        legacy_actor_id: cmd.recovery?.legacy_actor_id ?? null,
        ...extra,
      } as Json,
      p_severity: "warning",
    });
    const { error } = await Promise.race([
      Promise.resolve(call),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("audit timeout")), AUDIT_TIMEOUT_MS),
      ),
    ]);
    return !error;
  } catch {
    return false;
  }
}

/**
 * Run one command that carries a `recovery` block. Returns the same result
 * shape as runSyncCommand; refusals carry a machine-readable `code`:
 *   owner_mismatch          not the command's explicit owner (held by the client)
 *   recovery_not_authorized caller is not an owner of the shop (permanent)
 *   recovery_not_supported  not one of the four recoverable commands (permanent)
 *   recovery_invalid        the operation is malformed or names another shop
 *   recovery_audit_failed   audit row not written; NOT run, transient
 */
export async function runRecoveryCommand(
  cmd: SyncCommandInput,
  ctx: RecoveryContext,
): Promise<SyncCommandResult> {
  const refuse = (code: string, error: string): SyncCommandResult => ({
    id: cmd.id,
    success: false,
    code,
    error,
  });

  // 1. Explicit owner only: no "ownerless" recovery, ever.
  if (!cmd.owner_user_id || cmd.owner_user_id !== ctx.user.id) {
    return refuse(
      "owner_mismatch",
      "This queued operation belongs to a different user",
    );
  }

  // 2. A server-verified owner of the shop.
  if (ctx.role !== "owner") {
    return refuse(
      "recovery_not_authorized",
      "Only a shop owner can recover held operations.",
    );
  }

  // 3. Only the four creator-scoped commands.
  if (!isRecoverableCommand(cmd.command)) {
    return refuse(
      "recovery_not_supported",
      "This kind of operation cannot be recovered.",
    );
  }

  // 4. Well formed, and for THIS shop (binds the role check above to it).
  const facts = recoveryFacts({
    id: cmd.id,
    shop_id: ctx.shopId,
    command: cmd.command,
    payload: cmd.payload,
  });
  if (!facts.ok) return refuse("recovery_invalid", facts.reason);

  // 5. Audit FIRST. No audit row, no execution.
  if (!(await writeAudit(ctx, cmd, RECOVERY_AUDIT_EVENTS.attempted))) {
    return {
      id: cmd.id,
      success: false,
      transient: true,
      code: "recovery_audit_failed",
      error:
        "The recovery could not be recorded in the audit log, so it was not run. It will be retried.",
    };
  }

  // 6. Run it like any other command, as the approving owner.
  const result = await runSyncCommand(cmd, {
    user: ctx.user,
    supabase: ctx.supabase,
    shopId: ctx.shopId,
    acceptLegacyOwner: false,
    // stable codes for the database's verdict (idempotency_conflict, ...)
    structuredErrors: true,
  });

  // The outcome is recorded best-effort: the attempt row above is the control.
  await writeAudit(
    ctx,
    cmd,
    result.success
      ? RECOVERY_AUDIT_EVENTS.completed
      : RECOVERY_AUDIT_EVENTS.failed,
    result.success
      ? {}
      : {
          code: result.code ?? null,
          // from the structured code, never from message text
          conflict: result.code === RECOVERY_ERROR_CODES.conflict,
          transient: result.transient === true,
        },
  );
  return result;
}
