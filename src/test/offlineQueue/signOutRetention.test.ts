/**
 * The sign-out clear keeps every unsynced queue entry and every local row
 * it depends on; synced entries and pure caches are removed.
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
import type { MemoryDexie } from "@/test/helpers/memoryDexie";
import {
  A,
  B,
  SHOP,
  PRODUCT,
  CUSTOMER,
  id,
  db,
  session,
  entry,
  seedQueue,
  queueRow,
  put,
  setupOfflineQueueHarness,
  type TableName,
} from "@/test/helpers/offlineQueueHarness";
import { dependencyCases } from "@/test/helpers/queueDependencyCases";
import type { SyncCommand } from "@/types/app";
import { clearLocalDataPreservingQueue } from "@/lib/db/instance";
import { collectQueueDependencies } from "@/lib/sync/legacyOwnership";
import { flushQueue } from "@/lib/sync/queue";

setupOfflineQueueHarness();

/** Name of an in-memory table (the case table and controls use it). */
type T = TableName;

// ─── 3. Sign-out retention ────────────────────────────────────────────────────

describe("sign-out keeps every unsynced operation and its dependencies", () => {
  async function seedEverything() {
    const saleId = id();
    const paymentId = id();
    const returnId = id();
    const transferId = id();
    const newProductId = id();
    const unrelatedProduct = id();
    const syncedSaleId = id();

    await db.sales.put({
      id: saleId,
      shop_id: SHOP,
      synced: false,
      customer_id: CUSTOMER,
    } as never);
    await db.sale_items.put({
      id: id(),
      sale_id: saleId,
      product_id: PRODUCT,
    } as never);
    await db.sales.put({
      id: syncedSaleId,
      shop_id: SHOP,
      synced: true,
    } as never);
    await db.sale_items.put({
      id: id(),
      sale_id: syncedSaleId,
      product_id: unrelatedProduct,
    } as never);
    await db.stock_movements.put({
      id: id(),
      shop_id: SHOP,
      synced: false,
    } as never);
    await db.customer_payments.put({
      id: paymentId,
      shop_id: SHOP,
      customer_id: CUSTOMER,
    } as never);
    await db.customer_returns.put({
      id: returnId,
      shop_id: SHOP,
      customer_id: CUSTOMER,
    } as never);
    await db.customers.put({ id: CUSTOMER, shop_id: SHOP } as never);
    await db.stock_transfers.put({
      id: transferId,
      from_shop_id: SHOP,
    } as never);
    await db.inventory_movements.put({
      id: id(),
      shop_id: SHOP,
      reference_id: transferId,
    } as never);
    await db.products.put({ id: PRODUCT, shop_id: SHOP } as never);
    await db.products.put({ id: newProductId, shop_id: SHOP } as never);
    await db.products.put({ id: unrelatedProduct, shop_id: SHOP } as never);
    await db.shops.put({ id: SHOP } as never);
    await db.inventory_levels.put({ id: "lvl", shop_id: SHOP } as never);

    const q = {
      sale: entry({
        id: id(),
        user_id: A,
        payload: {
          sale: { id: saleId, customer_id: CUSTOMER },
          items: [{ product_id: PRODUCT }],
        },
      }),
      payment: entry({
        id: id(),
        user_id: A,
        command: "RECORD_CUSTOMER_PAYMENT",
        payload: { payment: { id: paymentId, customer_id: CUSTOMER } },
      }),
      ret: entry({
        id: id(),
        user_id: A,
        status: "failed",
        command: "PROCESS_CUSTOMER_RETURN",
        payload: {
          return: { id: returnId, customer_id: CUSTOMER, product_id: PRODUCT },
        },
      }),
      transfer: entry({
        id: transferId,
        user_id: B,
        command: "TRANSFER_STOCK",
        payload: { transfer: { transferId, sourceProductId: PRODUCT } },
      }),
      product: entry({
        id: id(),
        user_id: A,
        command: "MANAGE_PRODUCT",
        payload: { op: "INSERT", product: { id: newProductId } },
      }),
      synced: entry({
        id: id(),
        user_id: A,
        status: "synced",
        payload: { sale: { id: syncedSaleId } },
      }),
    };
    await seedQueue(...Object.values(q));
    return {
      q,
      saleId,
      paymentId,
      returnId,
      transferId,
      newProductId,
      unrelatedProduct,
      syncedSaleId,
    };
  }

  it("T8/T9/T10: pending + failed entries and all dependent rows survive; synced and cache rows go", async () => {
    const s = await seedEverything();
    session(null); // SIGNED_OUT

    const { retainedEntries } = await clearLocalDataPreservingQueue();

    expect(retainedEntries).toBe(5);
    const ids = (t: Parameters<MemoryDexie["rows"]>[0]) =>
      db
        .rows(t)
        .map((r) => r.id)
        .sort();
    expect(ids("sync_queue")).toEqual(
      [
        s.q.sale.id,
        s.q.payment.id,
        s.q.ret.id,
        s.q.transfer.id,
        s.q.product.id,
      ].sort(),
    );
    expect(ids("sales")).toEqual([s.saleId]);
    expect(db.rows("sale_items").map((r) => r.sale_id)).toEqual([s.saleId]);
    expect(db.rows("stock_movements")).toHaveLength(1);
    expect(ids("customer_payments")).toEqual([s.paymentId]);
    expect(ids("customer_returns")).toEqual([s.returnId]);
    expect(ids("customers")).toEqual([CUSTOMER]);
    expect(ids("stock_transfers")).toEqual([s.transferId]);
    expect(db.rows("inventory_movements")).toHaveLength(1);
    expect(ids("products")).toEqual([PRODUCT, s.newProductId].sort());
    expect(db.rows("shops")).toHaveLength(0);
    expect(db.rows("inventory_levels")).toHaveLength(0);
  });

  it("T8b: dependency collection covers every command type", () => {
    const deps = collectQueueDependencies([
      entry({
        id: id(),
        command: "CREATE_VARIANTS",
        payload: { productId: PRODUCT, variants: [{ id: "v1" }] },
      }),
      entry({
        id: id(),
        command: "MANAGE_CUSTOMER",
        payload: { customer: { id: CUSTOMER } },
      }),
      entry({
        id: id(),
        command: "RECORD_INVENTORY_MOVEMENT",
        payload: { movement: { id: "m1", product_id: PRODUCT } },
      }),
    ]);
    expect([...deps.product_variants]).toEqual(["v1"]);
    expect([...deps.customers]).toEqual([CUSTOMER]);
    expect([...deps.inventory_movements]).toEqual(["m1"]);
    expect([...deps.products]).toEqual([PRODUCT]);
  });

  // T29 — every dependency case (see helpers/queueDependencyCases.ts). Each
  // touched table also gets an unrelated synced row, which must be removed.
  it.each(dependencyCases)(
    "T29: sign-out keeps the dependencies of %s; unrelated synced rows go",
    async (_l, setup) => {
      const c = await setup();
      // Unrelated, fully synced rows in every touched table must be removed.
      const unrelated: Array<[T, string]> = [];
      for (const t of new Set(c.keep.map(([t]) => t))) {
        const u = id();
        await put(t, {
          id: u,
          synced: true,
          sale_id: id(),
          po_id: id(),
          product_id: id(),
        });
        unrelated.push([t, u]);
      }
      await seedQueue(c.entry);
      await clearLocalDataPreservingQueue();
      for (const [t, rid] of c.keep)
        expect(
          db.rows(t).map((r) => r.id),
          `${t} ${rid}`,
        ).toContain(rid);
      for (const [t, rid] of [...c.drop, ...unrelated])
        expect(
          db.rows(t).map((r) => r.id),
          `${t} ${rid}`,
        ).not.toContain(rid);
    },
  );

  // T42 — the same cases for EVERY retained status (T29 uses one status per
  // case). The entry itself must survive unchanged, its dependencies must
  // stay, and unrelated synced rows plus an old synced entry must go.
  const retainedStatuses = ["pending", "failed", "quarantined"] as const;
  const statusMatrix = dependencyCases.flatMap(([label, setup]) =>
    retainedStatuses.map(
      (status) =>
        [status, label, setup] as [typeof status, string, typeof setup],
    ),
  );

  it.each(statusMatrix)(
    "T42: sign-out keeps a %s entry and its dependencies: %s",
    async (status, _l, setup) => {
      const c = await setup();
      const unrelated: Array<[T, string]> = [];
      for (const t of new Set(c.keep.map(([t]) => t))) {
        const u = id();
        await put(t, {
          id: u,
          synced: true,
          sale_id: id(),
          po_id: id(),
          product_id: id(),
        });
        unrelated.push([t, u]);
      }
      const e: SyncCommand =
        status === "quarantined"
          ? {
              ...c.entry,
              status,
              user_id: null,
              quarantined_from: "pending",
              quarantine_reason: "legacy_owner_unknown",
            }
          : {
              ...c.entry,
              status,
              user_id: A,
              attempts: status === "failed" ? 5 : 0,
            };
      const synced = entry({ id: id(), user_id: A, status: "synced" });
      await seedQueue(e, synced);

      const { retainedEntries } = await clearLocalDataPreservingQueue();

      expect(retainedEntries).toBe(1);
      expect(queueRow(e.id)).toEqual(e);
      expect(queueRow(synced.id)).toBeUndefined();
      for (const [t, rid] of c.keep)
        expect(
          db.rows(t).map((r) => r.id),
          `${t} ${rid}`,
        ).toContain(rid);
      for (const [t, rid] of unrelated)
        expect(
          db.rows(t).map((r) => r.id),
          `${t} ${rid}`,
        ).not.toContain(rid);
    },
  );

  it("T14: concurrent sign-out in two tabs is idempotent and loses nothing", async () => {
    const s = await seedEverything();
    const [r1, r2] = await Promise.all([
      clearLocalDataPreservingQueue(),
      clearLocalDataPreservingQueue(),
    ]);
    expect([r1.retainedEntries, r2.retainedEntries]).toEqual([5, 5]);
    expect(db.rows("sync_queue")).toHaveLength(5);
    expect(db.rows("sales").map((r) => r.id)).toEqual([s.saleId]);
  });

  it("T15: a tab clearing while another tab is mid-flush neither loses nor duplicates the entry", async () => {
    session(A);
    const e = entry({
      id: id(),
      user_id: A,
      payload: { sale: { id: id() }, items: [] },
    });
    await seedQueue(e);
    let release!: (v: Response) => void;
    vi.mocked(global.fetch).mockReturnValue(
      new Promise<Response>((r) => (release = r)),
    );

    const flushing = flushQueue(SHOP); // tab 1
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    await clearLocalDataPreservingQueue(); // tab 2 signs out meanwhile
    expect(queueRow(e.id)?.status).toBe("pending"); // still kept

    release({
      ok: true,
      status: 200,
      json: async () => ({ results: [{ id: e.id, success: true }] }),
    } as Response);
    await flushing;
    expect(queueRow(e.id)?.status).toBe("synced");
    expect(db.rows("sync_queue")).toHaveLength(1);
  });
});
