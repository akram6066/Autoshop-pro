/**
 * The 90-day TTL prune never removes unsynced work, whatever its age.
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
import type { SyncCommand } from "@/types/app";
import type { MemoryDexie } from "@/test/helpers/memoryDexie";
import {
  A,
  id,
  db,
  entry,
  seedQueue,
  queueRow,
  put,
  setupOfflineQueueHarness,
  type TableName,
} from "@/test/helpers/offlineQueueHarness";
import { dependencyCases } from "@/test/helpers/queueDependencyCases";
import { pruneOldData } from "@/lib/db/instance";

setupOfflineQueueHarness();

/** Name of an in-memory table (the case table and controls use it). */
type T = TableName;

// ─── 3b. 90-day TTL prune never drops unsynced work ───────────────────────────

describe("pruneOldData (90-day TTL) keeps unsynced work of any age", () => {
  const OLD = "2025-01-01T00:00:00.000Z"; // far beyond 90 days before today
  const NEW = new Date().toISOString();

  it("T30: pending / failed / quarantined entries older than 90 days keep their sales, items and movements; old synced data is pruned", async () => {
    const [pSale, fSale, qSale, synSale] = [id(), id(), id(), id()];
    const [pItem, fItem, qItem, synItem] = [id(), id(), id(), id()];
    const [pMove, synMove, refMove] = [id(), id(), id()];
    // Local rows, all older than the cutoff.
    await db.sales.put({ id: pSale, synced: false, created_at: OLD } as never);
    await db.sales.put({ id: fSale, synced: false, created_at: OLD } as never);
    // Legacy quarantined sale whose local row was (wrongly) marked synced.
    await db.sales.put({ id: qSale, synced: true, created_at: OLD } as never);
    await db.sales.put({ id: synSale, synced: true, created_at: OLD } as never);
    for (const [iid, sid] of [
      [pItem, pSale],
      [fItem, fSale],
      [qItem, qSale],
      [synItem, synSale],
    ])
      await db.sale_items.put({ id: iid, sale_id: sid } as never);
    await db.stock_movements.put({
      id: pMove,
      synced: false,
      created_at: OLD,
    } as never);
    await db.stock_movements.put({
      id: synMove,
      synced: true,
      created_at: OLD,
    } as never);
    await db.stock_movements.put({
      id: refMove,
      synced: true,
      created_at: OLD,
    } as never);

    const pending = entry({
      id: id(),
      user_id: A,
      created_at: OLD,
      payload: { sale: { id: pSale }, items: [] },
    });
    const failed = entry({
      id: id(),
      user_id: A,
      status: "failed",
      attempts: 5,
      created_at: OLD,
      payload: { sale: { id: fSale }, items: [] },
    });
    const quarantined = entry({
      id: id(),
      status: "quarantined",
      quarantine_reason: "legacy_owner_unknown",
      created_at: OLD,
      payload: { id: qSale },
    });
    const movement = entry({
      id: id(),
      user_id: A,
      command: "RECORD_STOCK_MOVEMENT",
      created_at: OLD,
      payload: { movement: { id: refMove } },
    });
    const oldSynced = entry({
      id: id(),
      user_id: A,
      status: "synced",
      created_at: OLD,
      payload: { sale: { id: synSale } },
    });
    const newSynced = entry({
      id: id(),
      user_id: A,
      status: "synced",
      created_at: NEW,
    });
    await seedQueue(
      pending,
      failed,
      quarantined,
      movement,
      oldSynced,
      newSynced,
    );

    await pruneOldData();

    const ids = (t: Parameters<MemoryDexie["rows"]>[0]) =>
      db
        .rows(t)
        .map((r) => r.id)
        .sort();
    expect(ids("sync_queue")).toEqual(
      [pending.id, failed.id, quarantined.id, movement.id, newSynced.id].sort(),
    );
    expect(ids("sales")).toEqual([pSale, fSale, qSale].sort());
    expect(ids("sale_items")).toEqual([pItem, fItem, qItem].sort());
    expect(ids("stock_movements")).toEqual([pMove, refMove].sort());
  });

  it("T31: recent rows are untouched; PO items referenced by a retained legacy entry survive their parent's absence", async () => {
    const [recentSale, poItem] = [id(), id()];
    await db.sales.put({
      id: recentSale,
      synced: true,
      created_at: NEW,
    } as never);
    await db.po_items.put({ id: poItem, po_id: id() } as never); // parent gone
    await db.po_items.put({ id: "orphan", po_id: id() } as never);
    await seedQueue(
      entry({
        id: id(),
        command: "LEGACY_INSERT",
        status: "quarantined",
        quarantine_reason: "legacy_owner_unknown",
        payload: { id: poItem },
      }),
    );
    await pruneOldData();
    expect(db.rows("sales").map((r) => r.id)).toEqual([recentSale]);
    expect(db.rows("po_items").map((r) => r.id)).toEqual([poItem]);
  });

  // T38 — the same dependency cases through the 90-day TTL prune, for EVERY
  // retained status, with every row (kept rows, controls and the queue entry
  // itself) older than the cutoff. Controls in the tables the prune deletes
  // from must actually go, so the matrix cannot pass vacuously.
  const PRUNED = new Set<T>([
    "sales",
    "stock_movements",
    "sale_items",
    "po_items",
  ]);
  const OLD_TS = "2025-01-01T00:00:00.000Z";
  const retainedStatuses = ["pending", "failed", "quarantined"] as const;
  const matrix = dependencyCases.flatMap(([label, setup]) =>
    retainedStatuses.map(
      (status) =>
        [status, label, setup] as [typeof status, string, typeof setup],
    ),
  );

  it.each(matrix)(
    "T38: pruneOldData keeps a %s entry older than 90 days and its dependencies: %s",
    async (status, _l, setup) => {
      const c = await setup();
      for (const [t, rid] of c.keep)
        await db[t].update(rid, { created_at: OLD_TS } as never);

      const controls: Array<[T, string]> = [];
      for (const t of new Set([...c.keep.map(([t]) => t), ...PRUNED])) {
        const u = id();
        await put(t, {
          id: u,
          synced: true,
          created_at: OLD_TS,
          sale_id: id(), // orphan: parent absent
          po_id: id(),
          product_id: id(),
        });
        controls.push([t, u]);
      }
      const oldSynced = entry({
        id: id(),
        user_id: A,
        status: "synced",
        created_at: OLD_TS,
      });
      const e: SyncCommand =
        status === "quarantined"
          ? {
              ...c.entry,
              status,
              user_id: null,
              quarantined_from: "pending",
              quarantine_reason: "legacy_owner_unknown",
              created_at: OLD_TS,
            }
          : {
              ...c.entry,
              status,
              user_id: A,
              attempts: status === "failed" ? 5 : 0,
              created_at: OLD_TS,
            };
      await seedQueue(e, oldSynced);

      await pruneOldData();

      expect(queueRow(e.id)).toEqual(e);
      expect(queueRow(oldSynced.id)).toBeUndefined();
      for (const [t, rid] of c.keep)
        expect(
          db.rows(t).map((r) => r.id),
          `${t} ${rid}`,
        ).toContain(rid);
      for (const [t, rid] of controls) {
        const present = db.rows(t).some((r) => r.id === rid);
        // The prune only deletes from these tables; everything else is left
        // to the sign-out clear and the re-seed.
        expect(present, `${t} control ${rid}`).toBe(!PRUNED.has(t));
      }
    },
  );
});
