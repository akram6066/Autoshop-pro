/**
 * Shared fixtures for the offline-queue test files (src/test/offlineQueue).
 *
 * Every test runs against a fresh in-memory Dexie stand-in (memoryDexie),
 * shared by all simulated "tabs" in that test. Call setupOfflineQueueHarness()
 * once at the top of each test file; the file must also mock the Supabase
 * client and Sentry with the modules in offlineQueueMocks.ts.
 *
 * Not a test file itself (no .test. suffix).
 */
import { afterEach, beforeEach, vi } from "vitest";
import type { SyncCommand } from "@/types/app";
import { createMemoryDexie, type MemoryDexie } from "./memoryDexie";
import { mockFrom, mockGetSession, mockGetUser } from "./offlineQueueMocks";
import { __setDbForTests } from "@/lib/db/instance";
import { useAuthStore } from "@/stores/authStore";
import {
  resetOwnershipStateForTests,
  setSessionUserId,
} from "@/lib/sync/ownership";

export { mockGetSession, mockGetUser, mockFrom };

/** What the Auth server says about the access token (null = invalid / none). */
export function authServerUser(userId: string | null) {
  mockGetUser.mockResolvedValue(
    userId
      ? { data: { user: { id: userId } }, error: null }
      : { data: { user: null }, error: { message: "Auth session missing!" } },
  );
}

// ─── Fixture ids ──────────────────────────────────────────────────────────────

export const A = "aaaaaaaa-0000-4000-8000-00000000000a"; // user A
export const B = "bbbbbbbb-0000-4000-8000-00000000000b"; // user B
export const SHOP = "11111111-1111-4111-8111-111111111111";
export const SHOP2 = "22222222-2222-4222-8222-222222222222";
export const PRODUCT = "33333333-3333-4333-8333-333333333333";
export const CUSTOMER = "44444444-4444-4444-8444-444444444444";
export const id = () => crypto.randomUUID();

/** Name of an in-memory table. */
export type TableName = Parameters<MemoryDexie["rows"]>[0];

/** The current test's in-memory database (re-created before every test). */
export let db: MemoryDexie;

// ─── Lifecycle ────────────────────────────────────────────────────────────────

/** Register the per-test reset. Call once at the top level of a test file. */
export function setupOfflineQueueHarness(): void {
  beforeEach(() => {
    db = createMemoryDexie();
    __setDbForTests(db as never);
    resetOwnershipStateForTests();
    vi.clearAllMocks();
    useAuthStore.setState({
      user: null,
      userId: null,
      role: null,
      shopId: null,
      shops: [],
    });
    global.fetch = vi.fn();
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    serverMemberships([]);
    authServerUser(null);
  });

  afterEach(() => {
    __setDbForTests(null);
  });
}

// ─── Auth / server simulation ─────────────────────────────────────────────────

/** Simulate a Supabase session for `userId` (null = signed out). */
export function session(
  userId: string | null,
  role: "owner" | "staff" = "staff",
) {
  mockGetSession.mockResolvedValue({
    data: { session: userId ? { user: { id: userId } } : null },
    error: null,
  });
  setSessionUserId(userId);
  authServerUser(userId); // same user, unless a test forges the local session
  useAuthStore.setState({
    user: userId ? ({ id: userId } as never) : null,
    userId,
    role: userId ? role : null,
    shopId: SHOP,
  });
}

/** Server-side shop_members rows visible to the caller (RLS: own rows). */
export function serverMemberships(
  rows: Array<{ shop_id: string; role: "owner" | "staff" }>,
) {
  mockFrom.mockImplementation((table: string) => {
    const filters: Record<string, unknown> = {};
    const result = () =>
      table === "shop_members"
        ? rows.filter((r) =>
            Object.entries(filters).every(
              ([k, v]) =>
                k === "user_id" || (r as Record<string, unknown>)[k] === v,
            ),
          )
        : [];
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters[col] = val;
        return builder;
      },
      maybeSingle: async () => ({ data: result()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve({ data: result(), error: null }).then(ok, ko),
    };
    return builder;
  });
}

/** Every /api/sync call answers with these per-command results. */
export function fetchResults(results: Array<Record<string, unknown>>) {
  vi.mocked(global.fetch).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ results }),
  } as Response);
}

/** The commands sent in the Nth /api/sync request. */
export function sentCommands(
  callIndex = 0,
): Array<{ id: string; owner_user_id?: string | null }> {
  const init = vi.mocked(global.fetch).mock.calls[
    callIndex
  ]?.[1] as RequestInit;
  return JSON.parse(String(init.body)).commands;
}

// ─── Queue entries ────────────────────────────────────────────────────────────

/** A pending RECORD_SALE entry for SHOP, overridden by `partial`. */
export function entry(
  partial: Partial<SyncCommand> & { id: string },
): SyncCommand {
  return {
    shop_id: SHOP,
    command: "RECORD_SALE",
    payload: {},
    status: "pending",
    error: null,
    attempts: 0,
    created_at: "2026-11-12T08:00:00.000Z",
    ...partial,
  };
}

/** A legacy (unowned) sale whose payload names `actor` as the seller. */
export function legacySale(actor: unknown, shop = SHOP): SyncCommand {
  const saleId = id();
  return entry({
    id: id(),
    shop_id: SHOP,
    command: "RECORD_SALE",
    payload: {
      sale: { id: saleId, shop_id: shop, user_id: actor },
      items: [{ id: id(), sale_id: saleId, product_id: PRODUCT, quantity: 1 }],
    },
  });
}

export async function seedQueue(...entries: SyncCommand[]) {
  for (const e of entries) await db.sync_queue.put(e as never);
}

export const queueRow = (qid: string) =>
  db.rows("sync_queue").find((r) => r.id === qid) as SyncCommand | undefined;

/** Insert a row directly into an in-memory table. */
export const put = (t: TableName, row: Record<string, unknown>) =>
  db[t].put(row as never);
