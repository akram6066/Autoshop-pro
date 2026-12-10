/**
 * TEMPORARY legacy-client compatibility for POST /api/sync.
 *
 * Builds before queue ownership (Dexie V10) never send `owner_user_id`. The
 * server refuses every such command (`owner_mismatch`), and those builds count
 * each refusal as a failed attempt: a stale tab or installed PWA marks its
 * whole queue `failed` within a few minutes of the new server going live.
 *
 * During a BOUNDED transition window the server may instead treat a command
 * with NO `owner_user_id` as the authenticated caller's own, which is exactly
 * what the previous server did. The window is off unless it is switched on.
 *
 *   enable    SYNC_LEGACY_OWNER_UNTIL=<ISO-8601 date-time>   e.g. 2026-12-15T00:00:00Z
 *   disable   unset the variable, or set it to a past date (no redeploy of
 *             code; it takes effect on the next server start / deploy)
 *
 * It fails CLOSED: a missing, unparsable, expired, or more-than-60-days-away
 * value leaves the window off, so a typo or a forgotten far-future date can
 * never keep it open.
 *
 * What it never does:
 *   * an EXPLICIT owner_user_id that differs from the caller is always refused;
 *   * the database membership and creator checks are untouched;
 *   * a legacy command whose own payload names a different actor (the user id
 *     the old client stamped into sale / payment / movement at enqueue time)
 *     is refused too. That hint is client-controlled, so it is used only to
 *     REFUSE, never to authorise.
 *
 * Remove this file, its two call sites (route.ts, runSyncCommand.ts) and
 * src/test/syncLegacyOwnerTransition.test.ts once the traffic criterion below
 * is met. Criterion: the route logs "[sync] legacy-owner" warnings; when a
 * full week has none (and after the window's end date at the latest), delete
 * the variable and then this code.
 */
import type { SyncCommandInput } from "./runSyncCommand";

export const LEGACY_OWNER_ENV = "SYNC_LEGACY_OWNER_UNTIL";

/** The window can never be set further ahead than this. */
export const MAX_LEGACY_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

export type LegacyOwnerReason =
  | "active"
  | "disabled"
  | "invalid"
  | "expired"
  | "too_far";

export interface LegacyOwnerStatus {
  active: boolean;
  reason: LegacyOwnerReason;
  /** ISO end of the window when one was configured and parsable. */
  until?: string;
}

/** Is the transition window open right now? Pure: clock and env are inputs. */
export function legacyOwnerStatus(
  now: Date = new Date(),
  raw: string | undefined = process.env[LEGACY_OWNER_ENV],
): LegacyOwnerStatus {
  const value = raw?.trim();
  if (!value) return { active: false, reason: "disabled" };

  const untilMs = Date.parse(value);
  if (Number.isNaN(untilMs)) return { active: false, reason: "invalid" };

  const until = new Date(untilMs).toISOString();
  if (untilMs <= now.getTime())
    return { active: false, reason: "expired", until };
  if (untilMs - now.getTime() > MAX_LEGACY_WINDOW_MS) {
    return { active: false, reason: "too_far", until };
  }
  return { active: true, reason: "active", until };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Where the old client stamped the acting user id inside the payload. */
const ACTOR_PATHS: Record<string, string> = {
  RECORD_SALE: "sale",
  RECORD_CUSTOMER_PAYMENT: "payment",
  RECORD_STOCK_MOVEMENT: "movement",
  RECORD_INVENTORY_MOVEMENT: "movement",
};

/**
 * True when a command without an owner carries, in its own payload, a valid
 * user id that is NOT the caller. Such an entry was queued by someone else
 * (a shared device), so it must not run as the caller.
 */
export function payloadNamesAnotherActor(
  cmd: Pick<SyncCommandInput, "command" | "payload">,
  callerId: string,
): boolean {
  const key = ACTOR_PATHS[cmd.command];
  if (!key) return false;
  const record = (cmd.payload as Record<string, unknown>)[key];
  if (!record || typeof record !== "object") return false;
  const actor = (record as Record<string, unknown>).user_id;
  return (
    typeof actor === "string" &&
    UUID_RE.test(actor) &&
    actor.toLowerCase() !== callerId.toLowerCase()
  );
}

/**
 * One aggregate line per request (never per command, never the payload):
 * how many commands arrived without an owner and what was done about them.
 * This is the traffic signal that tells you when the window can be closed.
 */
export function logLegacyOwnerTraffic(args: {
  status: LegacyOwnerStatus;
  missingOwner: number;
  total: number;
  shopId: string;
  userId: string;
}): void {
  if (args.missingOwner === 0) return;
  console.warn(
    `[sync] legacy-owner: ${args.missingOwner}/${args.total} command(s) without owner_user_id ` +
      (args.status.active
        ? "accepted as the caller's own (transition window open)"
        : `refused (transition window ${args.status.reason})`),
    {
      shop_id: args.shopId,
      user_id: args.userId,
      window: args.status.reason,
      until: args.status.until,
    },
  );
}
