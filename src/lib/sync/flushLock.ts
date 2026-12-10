/**
 * Flush lock + cross-tab channel for the offline sync queue.
 *
 * Two separate locks prevent two tabs or two rapid reconnects from replaying
 * the queue at the same time:
 *
 *   local lock   this tab's own flush. Set and cleared ONLY by withFlushLock
 *                (in its finally), never by a timer or another tab, so an
 *                in-flight request can never be overlapped from this tab.
 *   remote lock  advisory: another tab announced FLUSH_START. Cleared by its
 *                FLUSH_END, or REMOTE_LOCK_TTL_MS after its last heartbeat
 *                (a tab that died mid-flush must not block sync forever).
 *                The holder re-announces every REMOTE_HEARTBEAT_MS while it
 *                flushes, at most REMOTE_HEARTBEAT_MAX times.
 *
 * The cross-tab lock is best-effort (two tabs can still race on the very
 * first message; a throttled background tab may miss a heartbeat). Applying
 * a command at most once is the server's job: every money / stock RPC is
 * idempotent on the entry's ids / idempotency_key.
 */

const REMOTE_LOCK_TTL_MS = 10_000;
const REMOTE_HEARTBEAT_MS = 3_000;
const REMOTE_HEARTBEAT_MAX = 40; // ~2 minutes

export type SyncChannelMessage =
  | { type: "FLUSH_START"; shopId: string }
  | { type: "FLUSH_END"; shopId: string }
  | { type: "QUEUED"; shopId: string };

let localFlushing = false;
let remoteFlushing = false;
let remoteTimeout: ReturnType<typeof setTimeout> | null = null;
let broadcastChannel: BroadcastChannel | null = null;

// ─── Channel ──────────────────────────────────────────────────────────────────

/**
 * The shared channel, or null where BroadcastChannel is unavailable (SSR,
 * older browsers) or cannot be created. Never throws: callers run it while
 * holding the flush lock.
 */
export function getChannel(): BroadcastChannel | null {
  if (typeof window === "undefined") return null;
  if (typeof BroadcastChannel === "undefined") return null;
  if (!broadcastChannel) {
    try {
      broadcastChannel = new BroadcastChannel("autoshop_sync");
    } catch {
      return null;
    }
  }
  return broadcastChannel;
}

export function closeChannel(): void {
  if (broadcastChannel) {
    broadcastChannel.close();
    broadcastChannel = null;
  }
}

// ─── Lock state ───────────────────────────────────────────────────────────────

/** True while this tab flushes, or another tab has announced a flush. */
export function isFlushBusy(): boolean {
  return localFlushing || remoteFlushing;
}

/** Another tab announced (or re-announced) a flush. */
export function markRemoteFlush(): void {
  remoteFlushing = true;
  if (remoteTimeout) clearTimeout(remoteTimeout);
  remoteTimeout = setTimeout(() => {
    remoteFlushing = false;
    remoteTimeout = null;
  }, REMOTE_LOCK_TTL_MS);
}

/** Another tab finished its flush. Never touches this tab's own lock. */
export function clearRemoteFlush(): void {
  remoteFlushing = false;
  if (remoteTimeout) {
    clearTimeout(remoteTimeout);
    remoteTimeout = null;
  }
}

export async function waitForFlushIdle(timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (isFlushBusy() && Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ─── Holding the lock ─────────────────────────────────────────────────────────

/**
 * Run `fn` while holding this tab's flush lock and announcing it to other
 * tabs. Does nothing if any flush (local or remote) is already in progress.
 */
export async function withFlushLock(
  shopId: string,
  fn: () => Promise<void>,
): Promise<void> {
  await withFlushLockResult(shopId, fn);
}

/**
 * withFlushLock for a caller that needs fn's value, and needs to know whether it
 * ran at all (`ran: false` = a flush was already in progress; fn was NOT run).
 * While fn runs, this tab does not flush and other tabs are told to hold off
 * (best effort, see the header).
 */
export async function withFlushLockResult<T>(
  shopId: string,
  fn: () => Promise<T>,
): Promise<{ ran: boolean; value?: T }> {
  if (isFlushBusy()) return { ran: false };
  localFlushing = true;

  // Everything after taking the lock is inside try, so the lock is ALWAYS
  // released (there is no timer to release it otherwise).
  let channel: BroadcastChannel | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  // The channel may be closed mid-flush (sign-out calls closeChannel()), so
  // posting must never throw out of the flush or a timer callback.
  const post = (type: "FLUSH_START" | "FLUSH_END"): boolean => {
    try {
      channel?.postMessage({ type, shopId } satisfies SyncChannelMessage);
      return !!channel;
    } catch {
      return false;
    }
  };

  try {
    channel = getChannel();
    post("FLUSH_START");
    if (channel) {
      let beats = 0;
      heartbeat = setInterval(() => {
        if (++beats > REMOTE_HEARTBEAT_MAX || !post("FLUSH_START")) {
          if (heartbeat) clearInterval(heartbeat);
        }
      }, REMOTE_HEARTBEAT_MS);
    }
    const value = await fn();
    return { ran: true, value };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    localFlushing = false;
    post("FLUSH_END");
  }
}
