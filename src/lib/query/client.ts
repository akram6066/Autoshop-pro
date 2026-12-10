/**
 * The browser's React Query client, ONE PER AUTHENTICATED IDENTITY.
 *
 * Why: the cache used to be a tab-lifetime singleton that nothing cleared when the user changed, so
 * the next account in the same tab (owner signs out, staff signs in) could read the previous
 * account's cached data (identity-free keys such as ["subscription"] and ["shop-invites"], keys
 * shared by every user of a shop, optimistic updates) and a request started by the previous account
 * could still write into the cache after the switch.
 *
 * How: every change of identity replaces the client object.
 *   * Closures created under the old identity (a mutation continuation, an optimistic update, a
 *     rollback, an in-flight fetch) hold the OLD client. Whatever they write lands in an orphaned
 *     cache nobody reads: no per-call-site guard is needed, and nothing is attributed by timing.
 *   * Components read the client from context, so everything mounted afterwards gets the new one.
 *     When mounted observers would otherwise stay bound to the old client (a different user signed
 *     in while the tab kept its pages open), the provider is also remounted (remountKey).
 *   * The old client's queries are cancelled and dropped. Its MUTATION cache is deliberately left
 *     alone: a mutation that is still running keeps running to completion, so a legitimate offline
 *     write (the Dexie transaction and the queue entry) is never cancelled by an account change.
 *     Nothing here touches IndexedDB or the sync queue.
 *
 * When the client is replaced (decideAuthTransition):
 *     SIGNED_OUT                          -> replace; React keeps the old client until the old pages
 *                                            are gone (next route change / sign-in), see below
 *     signed-in user A -> a different B   -> replace + remount
 *     null -> user, same user again, TOKEN_REFRESHED, USER_UPDATED, repeated SIGNED_IN -> nothing
 * A sign-in after a sign-out needs no second replacement: the cache was already replaced at
 * sign-out, and not remounting keeps the login form alive while it finishes signing in.
 */
import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { logger } from "@/lib/api/logger";
import { looksTechnical, extractMessage } from "@/lib/api/errors";

/**
 * Central error reporting for every query and mutation.
 *
 * This never touches the UI: screens decide what to show (always through
 * friendlyError). It guarantees the REAL error is recorded (Sentry + console)
 * even when a screen shows only a friendly message, and that connectivity
 * blips - expected in an offline-first app - do not flood the logs.
 */
function reportClientError(
  source: "query" | "mutation",
  err: unknown,
  key: unknown,
): void {
  const msg = extractMessage(err) ?? "";
  const offline =
    typeof navigator !== "undefined" && navigator.onLine === false;
  if (offline || /failed to fetch|network|load failed|abort/i.test(msg)) return;
  // Business refusals (plain sentences written for users) are not defects.
  if (msg && !looksTechnical(msg) && msg.length < 150) return;
  try {
    logger.error(`[${source}] unexpected failure`, err, { key });
  } catch {
    // Reporting must never break the app.
  }
}

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (err, query) => reportClientError("query", err, query.queryKey),
    }),
    mutationCache: new MutationCache({
      onError: (err, _vars, _ctx, mutation) =>
        reportClientError("mutation", err, mutation.options.mutationKey),
    }),
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000,
        retry: 3,
      },
    },
  });
}

export interface QueryClientSnapshot {
  client: QueryClient;
  /** Changes only when mounted observers must be rebuilt (a different user, no sign-out in between). */
  remountKey: number;
}

type Listener = () => void;

/** The newest client: what code outside React reads (getCurrentQueryClient). */
let current: QueryClient | undefined;
/** What React is given (the provider). It trails `current` between a sign-out and the page change. */
let exposed: QueryClientSnapshot | undefined;
/** The client React still has after a sign-out, waiting to be retired when its pages are gone. */
let retiring: QueryClient | undefined;
let adoptTimer: ReturnType<typeof setTimeout> | undefined;
/** Safety net: a sign-out that never changes the page still hands React the current client. */
const ADOPT_FALLBACK_MS = 5000;
let generation = 0;
/** undefined = no auth event seen yet; null = signed out; string = the signed-in user id. */
let lastUserId: string | null | undefined;
const listeners = new Set<Listener>();

function ensure(): void {
  if (!exposed) {
    current = makeQueryClient();
    exposed = { client: current, remountKey: 0 };
  }
}

function notify(): void {
  for (const l of [...listeners]) l();
}

/** What the provider renders. On the server a fresh client is returned every time (never shared). */
export function getQueryClientSnapshot(): QueryClientSnapshot {
  if (typeof window === "undefined")
    return { client: makeQueryClient(), remountKey: 0 };
  ensure();
  return exposed!;
}

/** The client of the CURRENT identity. Read it at call time; never keep it across an auth change. */
export function getCurrentQueryClient(): QueryClient {
  if (typeof window === "undefined") return makeQueryClient();
  ensure();
  return current!;
}

/** How many times the client has been replaced (tests and diagnostics). */
export function getQueryClientGeneration(): number {
  return generation;
}

export function subscribeQueryClient(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Replace the client for a new identity.
 *
 * `remount: true` (a DIFFERENT user while the pages stay open): React gets the new client at once
 * and the provider remounts, so the old pages are replaced, never re-rendered under the new client.
 * The old cache is dropped now.
 *
 * `remount: false` (a sign-out): the new client is the current one for all code, but React keeps the
 * OLD client until the old pages are gone (adoptPendingQueryClient, on the next route change or
 * sign-in). Why: TanStack Query refreshes the callbacks of a mutation that is still running on every
 * re-render of its component. Handing a still-mounted page the new client would make an in-flight
 * mutation's onSuccess / rollback write into the NEW session's cache.
 *
 * Either way every in-flight fetch of the old client is cancelled now, and the old client's
 * MUTATION cache is never touched (a running offline write completes).
 */
export function replaceQueryClient(options: { remount: boolean }): QueryClient {
  ensure();
  const old = current!;
  const next = makeQueryClient();
  current = next;
  generation += 1;
  // cancelQueries() cancels every fetch synchronously; a result arriving later is ignored by
  // TanStack Query (the retryer is already settled), and the cache entry is dropped below.
  void old.cancelQueries().catch(() => undefined);

  if (options.remount) {
    exposed = { client: next, remountKey: exposed!.remountKey + 1 };
    const toDrop = retiring ?? old;
    retiring = undefined;
    toDrop.getQueryCache().clear();
    if (toDrop !== old) old.getQueryCache().clear();
  } else {
    retiring = retiring ?? exposed!.client;
    if (!adoptTimer) {
      adoptTimer = setTimeout(() => {
        adoptTimer = undefined;
        adoptPendingQueryClient();
      }, ADOPT_FALLBACK_MS);
    }
  }
  notify();
  return next;
}

/**
 * The pages of the previous identity are gone (a route change after sign-out) or a user signed in:
 * hand React the current client and drop everything the old one still held. No remount: the new
 * pages were mounted after the sign-out and must not be rebuilt (a login form in the middle of
 * signing in must survive). Returns whether anything was pending.
 */
export function adoptPendingQueryClient(): boolean {
  if (adoptTimer) {
    clearTimeout(adoptTimer);
    adoptTimer = undefined;
  }
  if (!retiring) return false;
  const old = retiring;
  retiring = undefined;
  exposed = { client: current!, remountKey: exposed!.remountKey };
  old.getQueryCache().clear();
  notify();
  return true;
}

export type AuthTransition = "none" | "replace" | "replace-and-remount";

/**
 * Pure decision: what an auth event means for the cache. `previous` is the user id the cache was
 * last known to belong to (undefined = unknown, null = signed out).
 */
export function decideAuthTransition(
  previous: string | null | undefined,
  event: string,
  userId: string | null | undefined,
): { transition: AuthTransition; next: string | null | undefined } {
  if (event === "SIGNED_OUT") {
    return { transition: previous === null ? "none" : "replace", next: null };
  }
  if (!userId) {
    // An event without a user (INITIAL_SESSION with no session, ...) tells us nothing new.
    return {
      transition: "none",
      next: previous === undefined ? null : previous,
    };
  }
  if (previous === undefined || previous === null || previous === userId) {
    return { transition: "none", next: userId };
  }
  return { transition: "replace-and-remount", next: userId };
}

/**
 * Feed a Supabase auth event in. Synchronous on purpose (it runs inside the auth listener, which
 * must not await Supabase calls). Returns what it did.
 */
export function handleAuthIdentityEvent(
  event: string,
  userId: string | null | undefined,
): AuthTransition {
  const { transition, next } = decideAuthTransition(lastUserId, event, userId);
  lastUserId = next;
  if (transition === "replace") replaceQueryClient({ remount: false });
  else if (transition === "replace-and-remount")
    replaceQueryClient({ remount: true });
  else if (userId) adoptPendingQueryClient(); // a user signed in: the previous identity is over
  return transition;
}

/**
 * Cancel the in-flight fetches of one shop (a shop switch). Queries of that shop are keyed by its
 * id, so what the old shop's requests return can never land under the new shop's keys; this only
 * stops them from running on.
 */
export function cancelShopQueries(shopId: string | null | undefined): void {
  if (!shopId) return;
  void getCurrentQueryClient()
    .cancelQueries({ predicate: (q) => q.queryKey.includes(shopId) })
    .catch(() => undefined);
}

/**
 * For placeholderData: keep the previous result only when the previous query was for the SAME
 * scope (shop / product). A different scope's data must never stand in while the new one loads.
 */
export function isSameScope(
  previousQuery: { queryKey: readonly unknown[] } | undefined,
  scopeId: string | null | undefined,
): boolean {
  return (
    !!scopeId && !!previousQuery && previousQuery.queryKey.includes(scopeId)
  );
}

/** Test hook: forget everything (a fresh client, no known user). */
export function resetQueryClientForTests(): void {
  if (adoptTimer) clearTimeout(adoptTimer);
  adoptTimer = undefined;
  current = undefined;
  exposed = undefined;
  retiring = undefined;
  generation = 0;
  lastUserId = undefined;
  listeners.clear();
}
