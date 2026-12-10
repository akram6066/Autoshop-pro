/**
 * Executes one queued command for POST /api/sync and classifies the outcome.
 *
 *   owner check   a command runs only for the user who queued it
 *   timeout       each Supabase call gets RPC_TIMEOUT_MS
 *   transient     timeouts, exceptions and infrastructure SQLSTATEs are
 *                 flagged so the client retries without counting an attempt
 *
 * (`_lib` is a Next.js private folder: never routed.)
 */
import type { z } from "zod";
import { logger } from "@/lib/api/logger";
import { friendlyError } from "@/lib/api/errors";
import type { AuthedContext } from "@/lib/api/with-auth";
import type { syncPayloadSchema } from "@/lib/validations/api";
import { handlerFor, type Call } from "./commandHandlers";
import { payloadNamesAnotherActor } from "./legacyOwner";
import {
  classifyRecoveryDbError,
  IDEMPOTENCY_MISMATCH_DETAIL,
  RECOVERY_ERROR_CODES,
  type DbErrorInfo,
} from "@/lib/sync/recoveryProtocol";

export type SyncCommandInput = z.infer<
  typeof syncPayloadSchema
>["commands"][number];

export interface SyncCommandResult {
  id: string;
  success: boolean;
  error?: string;
  transient?: boolean;
  code?: string;
}

const RPC_TIMEOUT_MS = 10_000;

// Postgres SQLSTATEs that mean "infrastructure, retry later" rather than
// "this command is invalid": timeouts, lost connections, overload,
// serialization failures and deadlocks.
const TRANSIENT_DB_CODES = new Set([
  "57014",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "40001",
  "40P01",
  "53300",
  "53400",
]);

/** SQLSTATE the sync RPCs raise for authentication / authorization failures. */
const AUTH_DENIED_CODE = "42501";

/**
 * The RPCs' own authorization messages (RAISE ... USING ERRCODE = '42501').
 * They are safe to show and say exactly what was refused, so they pass
 * through instead of friendlyError's generic owner-permission text.
 */
const RPC_AUTH_MESSAGE =
  /^(Not authorized( for (this|source|destination) shop)?|Only owners can [a-z ]+|[A-Za-z ]+ does not belong to this shop)$/;

/**
 * Permanent message for a 42501 refusal: the RPC's own message when it is a
 * known authorization message, otherwise a generic, accurate one.
 */
function authDeniedMessage(raw: string | undefined): string {
  const msg = (raw ?? "").trim();
  return RPC_AUTH_MESSAGE.test(msg)
    ? msg
    : "You are not allowed to do this in this shop.";
}

export async function runSyncCommand(
  cmd: SyncCommandInput,
  ctx: AuthedContext & {
    shopId: string;
    /**
     * TEMPORARY (see ./legacyOwner.ts): while true, a command with NO
     * owner_user_id runs as the caller. Off by default; an explicit owner
     * that differs from the caller is refused either way.
     */
    acceptLegacyOwner?: boolean;
    /**
     * Recovery commands only: add a STABLE `code` (idempotency_conflict,
     * duplicate_key, rejected) derived from the database error's SQLSTATE and
     * DETAIL. Ordinary commands never get one, so their results are unchanged.
     */
    structuredErrors?: boolean;
  },
): Promise<SyncCommandResult> {
  const { user, supabase, shopId } = ctx;

  // Never execute a queued command on behalf of anyone but its creator.
  const ownerOk = cmd.owner_user_id
    ? cmd.owner_user_id === user.id
    : ctx.acceptLegacyOwner === true &&
      // a recovery always names its owner: the legacy window never applies
      !cmd.recovery &&
      !payloadNamesAnotherActor(cmd, user.id);
  if (!ownerOk) {
    return {
      id: cmd.id,
      success: false,
      code: "owner_mismatch",
      error: "This queued operation belongs to a different user",
    };
  }

  let error: string | null = null;
  let transient = false;
  /** The RPC refused with 42501; its raw message (if any). */
  let authDenied: { message?: string } | null = null;
  /** The database error of the failing call (SQLSTATE, DETAIL, message). */
  let dbError: DbErrorInfo | null = null;

  // supabase.rpc() returns a PromiseLike (thenable), not a true Promise.
  // Promise.resolve() converts it to a real Promise before racing.
  const call: Call = async <T>(thenable: PromiseLike<T>): Promise<T> => {
    const result = await Promise.race([
      Promise.resolve(thenable),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("RPC timeout")), RPC_TIMEOUT_MS),
      ),
    ]);
    const err = (
      result as {
        error?: {
          code?: string;
          message?: string;
          details?: string | null;
        } | null;
      }
    )?.error;
    const code = err?.code;
    // Only the LATEST call's refusal / database error is reported: a handler
    // that replays after a refusal (MANAGE_PRODUCT without a staff price) must
    // not have a stale 42501 from its first call classify the second result.
    authDenied = null;
    dbError = null;
    if (code && TRANSIENT_DB_CODES.has(code)) transient = true;
    if (code === AUTH_DENIED_CODE) authDenied = { message: err?.message };
    if (err && code) {
      dbError = { code, details: err.details, message: err.message };
    }
    return result;
  };

  try {
    const handler = handlerFor(cmd.command);
    error = handler
      ? await handler({ p: cmd.payload, commandId: cmd.id, supabase, call })
      : `Unknown command: ${cmd.command}`;
  } catch (err) {
    // Timeouts and unexpected exceptions are infrastructure failures: the
    // client keeps the entry pending without counting an attempt.
    transient = true;
    error = friendlyError(err, "Internal server error");
    logger.error("Sync command failed", err, {
      command: cmd.command,
      shop_id: shopId,
    });
  }

  // 42501 from the RPC. "Unauthenticated" means the session was lost mid-
  // request: temporary, the client retries after re-authenticating. Any other
  // 42501 is a permanent refusal: report it accurately (not friendlyError's
  // owner-permission text) with a machine-readable code so the client marks
  // the entry failed instead of retrying it.
  const denied = authDenied as { message?: string } | null;
  if (error && denied && !transient) {
    if ((denied.message ?? "").trim() === "Unauthenticated") {
      return {
        id: cmd.id,
        success: false,
        error: "Your session expired. This will sync after you sign in again.",
        transient: true,
      };
    }
    return {
      id: cmd.id,
      success: false,
      code: "not_authorized",
      error: authDeniedMessage(denied.message),
    };
  }

  // Recovery commands get a stable, structured code for the database's own
  // verdict (never derived from message wording). Infrastructure failures stay
  // `transient` with no code; authorization refusals returned above.
  const db = dbError as DbErrorInfo | null;
  const structured =
    ctx.structuredErrors === true && error && !transient && db
      ? classifyRecoveryDbError(db)
      : undefined;
  // A content mismatch (same id / key, same creator, DIFFERENT request) gets its stable
  // code for EVERY command, not only recoveries: the client must never treat it as a
  // duplicate-key retry or as proof that nothing was recorded, whatever the wording.
  const mismatch =
    error && !transient && db?.details === IDEMPOTENCY_MISMATCH_DETAIL
      ? RECOVERY_ERROR_CODES.mismatch
      : undefined;
  const code = structured ?? mismatch;

  return {
    id: cmd.id,
    success: !error,
    error: error ?? undefined,
    ...(code ? { code } : {}),
    ...(error && transient ? { transient: true } : {}),
  };
}
