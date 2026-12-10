/**
 * Seeding customers from the server while keeping unsynced local work
 * visible: queued customer edits overlay server data, queued payments and
 * credit sales adjust balances, and offline-created customers are kept.
 * Quarantined entries never reach the server, so they never change balances
 * or overlay data here. Re-exported from lib/db/instance.ts.
 */
import { getDb } from "./client";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isFailedRecoveryEntry } from "@/lib/sync/recoveryProtocol";
import type { Customer, SyncCommand } from "@/types/app";

type Row = Record<string, unknown>;

interface PendingCustomerChanges {
  /** Customers whose local row must not be deleted as stale. */
  keepIds: Set<string>;
  /** Queued INSERT / UPDATE rows (overlay server data, or add if new). */
  edits: Customer[];
  /** Balance change still to reach the server, per customer id. */
  balanceDeltas: Map<string, number>;
}

function pendingCustomerChanges(
  entries: SyncCommand[],
): PendingCustomerChanges {
  const keepIds = new Set<string>();
  const edits: Customer[] = [];
  const balanceDeltas = new Map<string, number>();
  const addBalance = (id: string, amount: number) =>
    balanceDeltas.set(id, (balanceDeltas.get(id) || 0) + amount);

  for (const cmd of entries) {
    // A FAILED recovery attempt was not applied and nothing retries it: it must
    // not move a balance. (Ordinary failed entries are unchanged.)
    if (isFailedRecoveryEntry(cmd)) continue;

    // Quarantined: only keep an offline-created local row from being deleted.
    if (isQuarantinedEntry(cmd)) {
      if (cmd.command === "MANAGE_CUSTOMER") {
        const cust = cmd.payload?.customer as Row | undefined;
        if (typeof cust?.id === "string") keepIds.add(cust.id);
      }
      continue;
    }

    if (cmd.command === "MANAGE_CUSTOMER") {
      const cust = cmd.payload?.customer as Row | undefined;
      if (!cust?.id) continue;
      keepIds.add(cust.id as string);
      if (cmd.payload?.op === "INSERT" || cmd.payload?.op === "UPDATE") {
        edits.push(cust as unknown as Customer);
      }
    } else if (cmd.command === "RECORD_CUSTOMER_PAYMENT") {
      const payment = cmd.payload?.payment as Row | undefined;
      const cid = payment?.customer_id as string | undefined;
      const amt = payment?.amount as number | undefined;
      if (cid && typeof amt === "number") addBalance(cid, amt);
    } else if (cmd.command === "RECORD_SALE") {
      const sale = cmd.payload?.sale as Row | undefined;
      const cid = sale?.customer_id as string | undefined;
      const debt =
        Number(sale?.total_amount || 0) - Number(sale?.amount_paid || 0);
      if (cid && debt > 0) addBalance(cid, -debt);
    }
  }
  return { keepIds, edits, balanceDeltas };
}

/**
 * Seed customers for a shop into IndexedDB (bulk upsert).
 * Uses sync_queue to correctly determine offline creations.
 */
export async function seedCustomers(
  shopId: string,
  customers: Customer[],
): Promise<Customer[]> {
  const db = getDb();

  const unsynced = await db.sync_queue
    .where("shop_id")
    .equals(shopId)
    .filter((cmd) => cmd.status !== "synced")
    .toArray();
  const { keepIds, edits, balanceDeltas } = pendingCustomerChanges(unsynced);
  const delta = (id: string) => balanceDeltas.get(id) || 0;

  const adjustedCustomers = customers.map((c) => {
    const pendingUpdate = edits.find((u) => u.id === c.id);
    if (pendingUpdate) {
      return {
        ...c,
        ...pendingUpdate,
        balance: (pendingUpdate.balance || c.balance) + delta(c.id),
      };
    }
    return { ...c, balance: c.balance + delta(c.id) };
  });

  // Add purely offline created customers that aren't from the server yet
  for (const c of edits) {
    if (!adjustedCustomers.some((ac) => ac.id === c.id)) {
      adjustedCustomers.push({ ...c, balance: (c.balance || 0) + delta(c.id) });
    }
  }

  const remoteIds = new Set(adjustedCustomers.map((c) => c.id));
  const localCustomers = await db.customers
    .where("shop_id")
    .equals(shopId)
    .toArray();
  const staleIds = localCustomers
    .filter((c) => !remoteIds.has(c.id) && !keepIds.has(c.id))
    .map((c) => c.id);

  await db.transaction("rw", db.customers, async () => {
    if (staleIds.length > 0) await db.customers.bulkDelete(staleIds);
    await db.customers.bulkPut(adjustedCustomers);
  });

  return adjustedCustomers;
}
