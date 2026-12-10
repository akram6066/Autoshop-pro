/**
 * Runtime ownership for the offline sync queue.
 *
 *   resolveEnqueueOwner()     — SYNCHRONOUS owner for NEW entries. Safe to call
 *                               inside a Dexie transaction (no awaits).
 *   getAuthenticatedUserId()  — the live Supabase session user. The ONLY id that
 *                               may sync or retry entries (the server re-checks
 *                               it against the request's own auth cookie).
 *   verifyShopRole()          — server-verified membership + role for a shop
 *                               (shop_members row of the authenticated user).
 *
 * The persisted store userId is never trusted on its own: whenever a session
 * user is known it overrides (and rewrites) the persisted value, and the
 * persisted value is used only to stamp entries created while no session is
 * available (offline). Such entries still sync only when that same user is
 * authenticated.
 */
import { useAuthStore } from "@/stores/authStore";
import type { QueueOwnerSource, UserRole } from "@/types/app";
import { isUuid } from "./legacyOwnership";

/** Last session user reported by Supabase auth events / getSession(). */
let sessionUserId: string | null = null;

/** Called on every Supabase auth event and after every getSession(). */
export function setSessionUserId(id: string | null | undefined): void {
  sessionUserId = isUuid(id) ? id : null;
  if (sessionUserId) {
    const state = useAuthStore.getState();
    if (state.userId !== sessionUserId) state.setVerifiedUserId(sessionUserId);
  }
}

/** Test hook. */
export function resetOwnershipStateForTests(): void {
  sessionUserId = null;
}

export interface ResolvedOwner {
  userId: string;
  source: QueueOwnerSource;
}

/** Synchronous: never awaits, so it can run inside Dexie transactions. */
export function resolveEnqueueOwner(): ResolvedOwner | null {
  if (sessionUserId) return { userId: sessionUserId, source: "session" };

  const state = useAuthStore.getState();
  const memoryUserId = state.user?.id; // verified by getUser() in setAll()
  if (isUuid(memoryUserId)) {
    if (state.userId !== memoryUserId) state.setVerifiedUserId(memoryUserId);
    return { userId: memoryUserId, source: "session" };
  }

  if (isUuid(state.userId))
    return { userId: state.userId, source: "persisted" };
  return null;
}

/** Owner whose entries the UI shows (no network). Not an authorization check. */
export function getDisplayOwnerId(): string | null {
  return resolveEnqueueOwner()?.userId ?? null;
}

/**
 * The browser Supabase client module, imported lazily (keeps it out of the
 * Dexie upgrade / SSR paths) and only ONCE: concurrent callers (e.g. two
 * discards in parallel) share the same import.
 */
let supabaseClientModule: Promise<
  typeof import("@/lib/supabase/client")
> | null = null;
function loadSupabaseClient() {
  // A failed import (e.g. offline chunk load) is not cached: retry next time.
  supabaseClientModule ??= import("@/lib/supabase/client").catch((err) => {
    supabaseClientModule = null;
    throw err;
  });
  return supabaseClientModule;
}

async function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms),
    ),
  ]);
}

/**
 * The authenticated Supabase user, or null. NEVER falls back to the persisted
 * store id.
 *   1. getSession(): if it answers, its answer is final (no session => null).
 *   2. Only if getSession() itself errors or times out: the id from the latest
 *      Supabase auth event, then the in-memory user verified by getUser().
 * The server re-validates every sync request against its own auth cookie.
 */
export async function getAuthenticatedUserId(): Promise<string | null> {
  try {
    const { createClient } = await loadSupabaseClient();
    const { data, error } = await withTimeout(
      createClient().auth.getSession(),
      5000,
    );
    if (!error) {
      const id = data?.session?.user?.id ?? null;
      if (isUuid(id)) {
        setSessionUserId(id);
        return id;
      }
      return null; // Supabase says: no session.
    }
  } catch {
    // fall through to session-derived fallbacks
  }
  if (sessionUserId) return sessionUserId;
  const memoryUserId = useAuthStore.getState().user?.id;
  return isUuid(memoryUserId) ? memoryUserId : null;
}

/**
 * The user id as validated by the Supabase Auth server (auth.getUser()
 * checks the access token's signature and revocation over the network).
 * Unlike getSession(), nothing stored on this device can change the answer.
 * null when offline, signed out, or the token is invalid.
 */
export async function getServerVerifiedUserId(): Promise<string | null> {
  try {
    const { createClient } = await loadSupabaseClient();
    const { data, error } = await withTimeout(
      createClient().auth.getUser(),
      8000,
    );
    const id = data?.user?.id;
    return !error && isUuid(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Server-verified role of the authenticated user in `shopId`: the identity
 * comes from the Auth server (getServerVerifiedUserId) and the role from
 * that user's own shop_members row, read through RLS with the same token.
 * null when offline, unauthenticated or not a member — callers must treat
 * null as "not authorized".
 */
export async function verifyShopRole(
  shopId: string,
): Promise<{ userId: string; role: UserRole } | null> {
  if (!isUuid(shopId)) return null;
  const userId = await getServerVerifiedUserId();
  if (!userId) return null;
  try {
    const { createClient } = await loadSupabaseClient();
    const { data, error } = await withTimeout(
      createClient()
        .from("shop_members")
        .select("role")
        .eq("shop_id", shopId)
        .eq("user_id", userId)
        .maybeSingle(),
      8000,
    );
    if (error || !data) return null;
    const role = (data as { role?: string }).role;
    return role === "owner" || role === "staff" ? { userId, role } : null;
  } catch {
    return null;
  }
}

// ─── Authorization for destructive / sensitive queue actions ─────────────────

export class SyncNotAuthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncNotAuthorizedError";
  }
}

/**
 * Permanent discard is restricted to shop OWNERS, verified against the
 * server (the authenticated user's own shop_members row for the ENTRY's shop).
 * Owners may discard failed entries of any member of that shop. Offline, or
 * when verification fails, nothing is discarded.
 */
export async function assertVerifiedShopOwner(shopId: string): Promise<void> {
  const verified = await verifyShopRole(shopId);
  if (!verified || verified.role !== "owner") {
    throw new SyncNotAuthorizedError(
      "Only a verified shop owner can discard failed operations. Connect to the internet and try again.",
    );
  }
}
