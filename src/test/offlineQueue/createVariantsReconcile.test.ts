/**
 * A synced CREATE_VARIANTS announces itself like other stock commands
 * (autoshop_sync_reconciled), so the UI re-reads the server's variants. That
 * matters for a legacy staff batch: /api/sync may have saved the sizes at the
 * PRODUCT's price instead of the queued one, and the local copies must be
 * replaced by the server's rows.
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
  SHOP,
  id,
  session,
  entry,
  seedQueue,
  queueRow,
  fetchResults,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { flushQueue } from "@/lib/sync/queue";

setupOfflineQueueHarness();

function listen() {
  const seen: Array<{ shopId?: string }> = [];
  const h = (e: Event) => seen.push((e as CustomEvent).detail);
  window.addEventListener("autoshop_sync_reconciled", h);
  return {
    seen,
    stop: () => window.removeEventListener("autoshop_sync_reconciled", h),
  };
}

const variantsEntry = (qid: string) =>
  entry({
    id: qid,
    user_id: A,
    command: "CREATE_VARIANTS",
    payload: {
      productId: id(),
      variants: [
        {
          id: id(),
          product_id: id(),
          size: "205",
          price: 999,
          quantity: 2,
          min_stock: 0,
        },
      ],
    },
  });

describe("flush: CREATE_VARIANTS", () => {
  it("success marks the entry synced and announces a reconcile for the shop", async () => {
    session(A);
    const qid = id();
    await seedQueue(variantsEntry(qid));
    fetchResults([{ id: qid, success: true }]);
    const l = listen();
    await flushQueue(SHOP);
    l.stop();
    expect(queueRow(qid)?.status).toBe("synced");
    expect(l.seen).toEqual([{ shopId: SHOP }]);
  });

  it("failure announces nothing (local rows are not claimed to be server truth)", async () => {
    session(A);
    const qid = id();
    await seedQueue(variantsEntry(qid));
    fetchResults([
      { id: qid, success: false, error: "Variants could not be saved" },
    ]);
    const l = listen();
    await flushQueue(SHOP);
    l.stop();
    expect(queueRow(qid)?.status).not.toBe("synced");
    expect(l.seen).toEqual([]);
  });
});
