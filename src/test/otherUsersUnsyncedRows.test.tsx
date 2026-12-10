/**
 * Offline views and another user's UNSYNCED work (lib/db/foreignUnsynced.ts), plus the shop scope of
 * the useShopVariants offline fallback. Real Dexie code over the in-memory stand-in.
 *
 *   * a user's offline view shows the shop's SYNCHRONIZED sales and their OWN unsynced ones, never
 *     another user's unsynced sales; unattributable unsynced work is shown to nobody;
 *   * another user's unsynced inventory movements (created by their retained queue entries) are
 *     hidden, synchronized ones are not;
 *   * nothing is deleted, claimed, flushed, retried or discarded by the other user: the owner's
 *     queue entries and rows survive the sign-out cleanup and a staff session, and the owner gets
 *     them back, still pending and still theirs;
 *   * NOT filtered, on purpose and documented in foreignUnsynced.ts: products, variants,
 *     customers, inventory levels (shared records that also carry pending local effects).
 */
vi.mock(
  "@/lib/supabase/client",
  async () =>
    (await import("@/test/helpers/offlineQueueMocks")).supabaseClientModule,
);
vi.mock(
  "@/lib/monitoring/sentry",
  async () => (await import("@/test/helpers/offlineQueueMocks")).sentryModule,
);

import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  A as OWNER,
  B as STAFF,
  SHOP,
  SHOP2,
  db,
  entry,
  id,
  put,
  queueRow,
  seedQueue,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { mockFrom } from "@/test/helpers/offlineQueueMocks";
import {
  getLocalSales,
  clearLocalDataPreservingQueue,
} from "@/lib/db/instance";
import {
  isOtherUsersUnsyncedSale,
  withoutOtherUsersPendingMovements,
} from "@/lib/db/foreignUnsynced";
import { flushQueue } from "@/lib/sync/queue";
import { useShopVariants } from "@/hooks/useVariants";

setupOfflineQueueHarness();

const SALE_SHARED = id();
const SALE_OWNER_UNSYNCED = id();
const SALE_STAFF_UNSYNCED = id();

const sale = (sid: string, user: string, synced: boolean) => ({
  id: sid,
  shop_id: SHOP,
  user_id: user,
  total_amount: 100,
  synced,
  status: "completed",
  created_at: "2026-12-05T08:00:00.000Z",
});

async function seedSales() {
  await put("sales", sale(SALE_SHARED, OWNER, true)); // synchronized: shared shop data
  await put("sales", sale(SALE_OWNER_UNSYNCED, OWNER, false));
  await put("sales", sale(SALE_STAFF_UNSYNCED, STAFF, false));
}
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

describe("getLocalSales: another user's unsynced sales", () => {
  it("staff see the synchronized sales and their own unsynced ones, not the owner's", async () => {
    await seedSales();
    session(STAFF, "staff");
    expect(ids(await getLocalSales(SHOP))).toEqual(
      [SALE_SHARED, SALE_STAFF_UNSYNCED].sort(),
    );
  });

  it("the owner sees the synchronized sales and their own unsynced ones, not the staff member's", async () => {
    await seedSales();
    session(OWNER, "owner");
    expect(ids(await getLocalSales(SHOP))).toEqual(
      [SALE_SHARED, SALE_OWNER_UNSYNCED].sort(),
    );
  });

  it("with nobody identified, unattributable unsynced sales are shown to no one; synchronized ones stay", async () => {
    await seedSales();
    session(null);
    expect(ids(await getLocalSales(SHOP))).toEqual([SALE_SHARED]);
  });

  it("the predicate: synchronized is shared, unsynced belongs to its creator only", () => {
    expect(
      isOtherUsersUnsyncedSale({ synced: true, user_id: OWNER }, STAFF),
    ).toBe(false);
    expect(
      isOtherUsersUnsyncedSale({ synced: false, user_id: OWNER }, STAFF),
    ).toBe(true);
    expect(
      isOtherUsersUnsyncedSale({ synced: false, user_id: STAFF }, STAFF),
    ).toBe(false);
    expect(
      isOtherUsersUnsyncedSale({ synced: false, user_id: OWNER }, null),
    ).toBe(true);
    expect(isOtherUsersUnsyncedSale({ user_id: OWNER }, STAFF)).toBe(false); // a row with no synced flag is not "unsynced work"
  });
});

describe("another user's unsynced inventory movements", () => {
  const M_OWNER = id();
  const M_STAFF = id();
  const M_SHARED = id();
  const movement = (mid: string, by: string | null) => ({
    id: mid,
    shop_id: SHOP,
    product_id: id(),
    movement_type: "IN",
    quantity: 5,
    performed_by: by,
    created_at: "2026-12-05T08:00:00.000Z",
  });
  const queued = (
    mid: string,
    owner: string,
    status: "pending" | "synced" = "pending",
  ) =>
    entry({
      id: id(),
      command: "RECORD_INVENTORY_MOVEMENT",
      user_id: owner,
      status,
      payload: {
        movement: {
          id: mid,
          product_id: id(),
          movement_type: "IN",
          quantity: 5,
        },
      },
    });

  it("hides the movements another user's retained entries create; keeps shared and own ones", async () => {
    await seedQueue(queued(M_OWNER, OWNER), queued(M_STAFF, STAFF));
    const rows = [
      movement(M_OWNER, OWNER),
      movement(M_STAFF, STAFF),
      movement(M_SHARED, OWNER),
    ];
    session(STAFF, "staff");
    expect(ids(await withoutOtherUsersPendingMovements(rows))).toEqual(
      [M_STAFF, M_SHARED].sort(),
    );
    session(OWNER, "owner");
    expect(ids(await withoutOtherUsersPendingMovements(rows))).toEqual(
      [M_OWNER, M_SHARED].sort(),
    );
  });

  it("an entry that has been synced no longer hides its movement (it is shared history by then)", async () => {
    await seedQueue(queued(M_OWNER, OWNER, "synced"));
    session(STAFF, "staff");
    expect(
      ids(await withoutOtherUsersPendingMovements([movement(M_OWNER, OWNER)])),
    ).toEqual([M_OWNER]);
  });

  it("an unattributable (ownerless, quarantined) entry's movement is hidden from everyone", async () => {
    await seedQueue(
      entry({
        id: id(),
        command: "RECORD_INVENTORY_MOVEMENT",
        user_id: null,
        status: "quarantined",
        payload: { movement: { id: M_OWNER } },
      }),
    );
    session(STAFF, "staff");
    expect(
      await withoutOtherUsersPendingMovements([movement(M_OWNER, null)]),
    ).toEqual([]);
  });
});

describe("the owner's pending work survives an account change, untouched and still theirs", () => {
  it("sign-out cleanup keeps it; a staff session cannot flush it; the owner gets it back pending", async () => {
    const entryId = id();
    const pendingEntry = entry({
      id: entryId,
      user_id: OWNER,
      owner_source: "session",
      command: "RECORD_SALE",
      payload: { sale: { id: SALE_OWNER_UNSYNCED, shop_id: SHOP }, items: [] },
    });
    await seedQueue(pendingEntry);
    await put("sales", sale(SALE_OWNER_UNSYNCED, OWNER, false));

    // the owner signs out: the real cleanup keeps unsynced work
    await clearLocalDataPreservingQueue();
    expect(queueRow(entryId)).toMatchObject({
      status: "pending",
      user_id: OWNER,
    });
    expect(db.rows("sales").map((r) => r.id)).toContain(SALE_OWNER_UNSYNCED);

    // staff sign in on the same device and sync: the owner's entry is neither sent nor changed
    session(STAFF, "staff");
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ results: [] }),
    } as Response);
    await flushQueue(SHOP);
    const sentIds = vi
      .mocked(global.fetch)
      .mock.calls.flatMap(([, init]) =>
        JSON.parse(String((init as RequestInit).body)).commands.map(
          (c: { id: string }) => c.id,
        ),
      );
    expect(sentIds).not.toContain(entryId);
    expect(queueRow(entryId)).toMatchObject({
      status: "pending",
      user_id: OWNER,
      attempts: 0,
    });
    expect(db.rows("sales").map((r) => r.id)).toContain(SALE_OWNER_UNSYNCED); // not deleted, just not shown to staff
    expect(ids(await getLocalSales(SHOP))).not.toContain(SALE_OWNER_UNSYNCED);

    // the owner signs back in: the same entry, same key, is theirs to sync, and visible to them again
    session(OWNER, "owner");
    expect(ids(await getLocalSales(SHOP))).toContain(SALE_OWNER_UNSYNCED);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ results: [{ id: entryId, success: true }] }),
    } as Response);
    await flushQueue(SHOP);
    const lastCall = vi.mocked(global.fetch).mock.calls.at(-1)!;
    const sent = JSON.parse(
      String((lastCall[1] as RequestInit).body),
    ).commands.map((c: { id: string }) => c.id);
    expect(sent).toContain(entryId);
  });
});

describe("useShopVariants offline fallback is scoped to the shop", () => {
  it("returns only the variants of the active shop's products, not every shop's retained rows", async () => {
    const P1 = id(); // shop SHOP
    const P2 = id(); // another shop
    await put("products", { id: P1, shop_id: SHOP, name: "A", quantity: 1 });
    await put("products", { id: P2, shop_id: SHOP2, name: "B", quantity: 1 });
    await put("product_variants", {
      id: "v1",
      product_id: P1,
      size: "205/55",
      quantity: 3,
    });
    await put("product_variants", {
      id: "v2",
      product_id: P2,
      size: "195/65",
      quantity: 4,
    });

    // the server cannot be reached: the query throws and the hook falls back to IndexedDB
    mockFrom.mockImplementation(() => {
      throw new TypeError("Failed to fetch");
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useShopVariants(SHOP), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    // (isSuccess is already true while the placeholder is shown: wait for the real result)
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false));
    expect(result.current.data!.map((v) => v.id)).toEqual(["v1"]);
  });
});
