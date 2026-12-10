/**
 * Reads the server ledger for one queued RECORD_INVENTORY_MOVEMENT. Read-only:
 * nothing is written here.
 *
 * POSITIVE EVIDENCE ONLY. A row that is this exact movement confirms it. Nothing
 * else proves anything: an empty answer may mean the movement is absent, but it
 * may equally mean it is not visible to this account (row-level security shows a
 * member only their shop's rows, and an ex-member nothing), or that an earlier
 * request has not committed YET. So an empty, failed, slow or mismatching read is
 * `inconclusive` and is never a reason to reverse local stock. The caller falls
 * back to replaying the original command (see movementReplay.ts).
 *
 * Two reads, because the movement id is a global key while the idempotency key
 * is only unique per shop.
 */
import {
  LEDGER_COLUMNS,
  expectedMovement,
  judgeLedgerRows,
  type LedgerRow,
  type LedgerVerdict,
} from "@/lib/sync/movementOutcome";
import type { SyncCommand } from "@/types/app";

const LOOKUP_TIMEOUT_MS = 8000;

const inconclusive = (reason: string): LedgerVerdict => ({
  kind: "inconclusive",
  reason,
});

async function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Never throws: any failure to get a clear positive answer is `inconclusive`. */
export async function lookupMovementVerdict(
  entry: SyncCommand,
): Promise<LedgerVerdict> {
  const exp = expectedMovement(entry);
  if (!exp) return judgeLedgerRows([], entry); // inconclusive, explains itself

  let byId: unknown;
  let byKey: unknown;
  try {
    const { createClient } = await import("@/lib/supabase/client");
    const supabase = createClient();
    [byId, byKey] = await withTimeout(
      Promise.all([
        supabase
          .from("inventory_movements")
          .select(LEDGER_COLUMNS)
          .eq("id", exp.id),
        supabase
          .from("inventory_movements")
          .select(LEDGER_COLUMNS)
          .eq("shop_id", exp.shopId)
          .eq("idempotency_key", exp.idempotencyKey),
      ]),
      LOOKUP_TIMEOUT_MS,
    );
  } catch (err) {
    return inconclusive(
      `the ledger could not be read (${err instanceof Error ? err.message : "no answer"})`,
    );
  }

  const rows: LedgerRow[] = [];
  for (const res of [byId, byKey] as Array<
    { data?: unknown; error?: { message?: string } | null } | undefined
  >) {
    if (!res || res.error || !Array.isArray(res.data)) {
      return inconclusive(
        `the ledger could not be read (${res?.error?.message ?? "unexpected answer"})`,
      );
    }
    rows.push(...(res.data as LedgerRow[]));
  }
  return judgeLedgerRows(rows, entry);
}
