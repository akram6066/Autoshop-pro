/**
 * Actions on the signed-in user's own work held in OTHER shops:
 *   exportOwnEntries  read-only copy of THEIR entries, identity from the Auth
 *                     server (never from data on the device);
 *   retryOtherShop    only after the server confirms current membership.
 * There is no discard path here at all.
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

import { describe, expect, it, vi } from "vitest";
import {
  A,
  B,
  SHOP,
  SHOP2,
  id,
  session,
  entry,
  seedQueue,
  queueRow,
  authServerUser,
  serverMemberships,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import {
  SyncNotAuthorizedError,
  exportOwnEntries,
  retryOtherShop,
} from "@/lib/sync/queue";

setupOfflineQueueHarness();

const NOT_A_MEMBER = "You are no longer a member of this shop.";

const syncOk = () =>
  vi.mocked(global.fetch).mockImplementation((async (
    _u: unknown,
    init?: RequestInit,
  ) => {
    const { commands } = JSON.parse(String(init?.body)) as {
      commands: Array<{ id: string }>;
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: commands.map((c) => ({ id: c.id, success: true })),
      }),
    } as Response;
  }) as typeof fetch);

describe("exportOwnEntries", () => {
  it("contains only the signed-in user's own pending / failed entries of that shop", async () => {
    session(A);
    const mine = entry({
      id: id(),
      user_id: A,
      shop_id: SHOP2,
      payload: { sale: { id: "s1" }, __localDeltaApplied: true },
    });
    const mineFailed = entry({
      id: id(),
      user_id: A,
      shop_id: SHOP2,
      status: "failed",
      error: NOT_A_MEMBER,
      attempts: 1,
    });
    const others = [
      entry({ id: id(), user_id: B, shop_id: SHOP2 }), // another user
      entry({ id: id(), user_id: null, shop_id: SHOP2 }), // legacy / unowned
      entry({
        id: id(),
        user_id: A,
        shop_id: SHOP2,
        status: "quarantined",
        quarantine_reason: "legacy_owner_unknown",
        quarantined_from: "pending",
      }),
      entry({ id: id(), user_id: A, shop_id: SHOP2, status: "synced" }),
      entry({ id: id(), user_id: A, shop_id: SHOP }), // another shop
    ];
    await seedQueue(mine, mineFailed, ...others);

    const out = await exportOwnEntries(SHOP2);

    expect(out.exported_by).toBe(A);
    expect(out.shop_id).toBe(SHOP2);
    expect(out.entries.map((e) => e.id).sort()).toEqual(
      [mine.id, mineFailed.id].sort(),
    );
    const failed = out.entries.find((e) => e.id === mineFailed.id)!;
    expect(failed).toMatchObject({ status: "failed", error: NOT_A_MEMBER });
    // internal bookkeeping is not exported; the real payload is
    const sale = out.entries.find((e) => e.id === mine.id)!;
    expect(sale.payload).toEqual({ sale: { id: "s1" } });
    // read-only: nothing changed
    expect(queueRow(mine.id).status).toBe("pending");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("is refused without an Auth-server-validated session", async () => {
    session(A);
    await seedQueue(entry({ id: id(), user_id: A, shop_id: SHOP2 }));
    authServerUser(null);
    await expect(exportOwnEntries(SHOP2)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
  });

  it("a forged local session cannot export someone else's queue (identity comes from the Auth server)", async () => {
    session(A); // the device claims to be A ...
    const aEntry = entry({ id: id(), user_id: A, shop_id: SHOP2 });
    const bEntry = entry({ id: id(), user_id: B, shop_id: SHOP2 });
    await seedQueue(aEntry, bEntry);
    authServerUser(B); // ... but the Auth server says the token is B's
    const out = await exportOwnEntries(SHOP2);
    expect(out.exported_by).toBe(B);
    expect(out.entries.map((e) => e.id)).toEqual([bEntry.id]); // never A's
  });

  it("works for a removed member (their own data), without changing or sending anything", async () => {
    session(A);
    serverMemberships([]); // no longer a member of SHOP2
    const e = entry({
      id: id(),
      user_id: A,
      shop_id: SHOP2,
      status: "failed",
      error: NOT_A_MEMBER,
    });
    await seedQueue(e);
    const out = await exportOwnEntries(SHOP2);
    expect(out.entries).toHaveLength(1);
    expect(queueRow(e.id).status).toBe("failed");
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("retryOtherShop", () => {
  async function failedEntries() {
    session(A);
    const e1 = entry({
      id: id(),
      user_id: A,
      shop_id: SHOP2,
      status: "failed",
      error: NOT_A_MEMBER,
      attempts: 1,
      payload: { sale: { id: "keep" } },
    });
    await seedQueue(e1);
    return e1;
  }

  it("a removed member is refused: nothing is reset, sent or deleted", async () => {
    const e1 = await failedEntries();
    serverMemberships([]); // the server says: no membership row
    await expect(retryOtherShop(SHOP2)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(queueRow(e1.id)).toMatchObject({
      status: "failed",
      error: NOT_A_MEMBER,
      payload: { sale: { id: "keep" } },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("is refused when membership cannot be confirmed (offline / signed out)", async () => {
    const e1 = await failedEntries();
    serverMemberships([{ shop_id: SHOP2, role: "staff" }]);
    authServerUser(null);
    await expect(retryOtherShop(SHOP2)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(queueRow(e1.id).status).toBe("failed");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("after the server confirms membership again, the entries are retried and sync", async () => {
    const e1 = await failedEntries();
    serverMemberships([{ shop_id: SHOP2, role: "staff" }]);
    syncOk();
    await retryOtherShop(SHOP2);
    expect(queueRow(e1.id).status).toBe("synced");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("membership revoked again between the check and the send: /api/sync still refuses and the entries stay failed", async () => {
    const e1 = await failedEntries();
    serverMemberships([{ shop_id: SHOP2, role: "staff" }]);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: NOT_A_MEMBER, code: "not_a_member" }),
    } as Response);
    await retryOtherShop(SHOP2);
    expect(queueRow(e1.id)).toMatchObject({
      status: "failed",
      error: NOT_A_MEMBER,
    });
  });

  it("only the user's own failed entries are reset, never another user's", async () => {
    const e1 = await failedEntries();
    const theirs = entry({
      id: id(),
      user_id: B,
      shop_id: SHOP2,
      status: "failed",
      error: "x",
    });
    await seedQueue(theirs);
    serverMemberships([{ shop_id: SHOP2, role: "staff" }]);
    syncOk();
    await retryOtherShop(SHOP2);
    expect(queueRow(e1.id).status).toBe("synced");
    expect(queueRow(theirs.id).status).toBe("failed");
  });
});
