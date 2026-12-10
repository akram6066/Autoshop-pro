/**
 * Fixtures for the owner-reviewed recovery tests (src/test/offlineQueue/
 * recovery*.test.ts): held (quarantined) legacy entries for the four
 * recoverable commands, and a Supabase `from()` mock that answers the owner
 * check and the "does this row exist on the server" reads.
 *
 * Not a test file itself (no .test. suffix).
 */
import type { SyncCommand, SyncCommandType } from "@/types/app";
import {
  A,
  CUSTOMER,
  PRODUCT,
  SHOP,
  entry,
  id,
  mockFrom,
  session,
} from "./offlineQueueHarness";

/** The staff member a legacy entry's payload names (UNVERIFIED hint). */
export const STAFF = "cccccccc-0000-4000-8000-00000000000c";

export const salePayload = (shop = SHOP) => {
  const saleId = id();
  return {
    sale: {
      id: saleId,
      shop_id: shop,
      user_id: STAFF,
      total_amount: 100,
      payment_method: "cash",
    },
    items: [
      {
        id: id(),
        sale_id: saleId,
        product_id: PRODUCT,
        quantity: 1,
        unit_price: 100,
      },
    ],
  };
};

export const paymentPayload = (shop = SHOP) => ({
  payment: {
    id: id(),
    shop_id: shop,
    customer_id: CUSTOMER,
    user_id: STAFF,
    amount: 50,
  },
});

export const movementPayload = (shop = SHOP) => ({
  movement: {
    id: id(),
    shop_id: shop,
    product_id: PRODUCT,
    movement_type: "ADJUSTMENT_IN",
    quantity: 2,
    user_id: STAFF,
  },
});

export const returnPayload = (
  saleId = id(),
  saleItemId = id(),
  shop = SHOP,
) => ({
  return: {
    id: id(),
    shop_id: shop,
    sale_id: saleId,
    sale_item_id: saleItemId,
    product_id: PRODUCT,
    quantity: 1,
    unit_price: 100,
  },
});

/** The payload for each recoverable command. */
export const PAYLOADS = {
  RECORD_SALE: salePayload,
  RECORD_CUSTOMER_PAYMENT: paymentPayload,
  RECORD_INVENTORY_MOVEMENT: movementPayload,
  PROCESS_CUSTOMER_RETURN: () => returnPayload(),
} as const;

/** A legacy entry held in quarantine, as the V10 upgrade leaves it. */
export function held(
  command: SyncCommandType,
  payload: Record<string, unknown>,
  over: Partial<SyncCommand> = {},
): SyncCommand {
  return entry({
    id: id(),
    command,
    payload,
    status: "quarantined",
    user_id: null,
    quarantined_from: "pending",
    quarantine_reason: "legacy_actor_unverified",
    legacy_actor_id: STAFF,
    ...over,
  });
}

type Row = Record<string, unknown>;

/**
 * Server-side data for the supabase client mock: the caller's shop role and
 * any rows the approval's existence reads should find. `shop_id` / `id`
 * filters are honoured, so a read that forgets the shop scope is visible.
 * `readLog` records every (table, filters) the code asked for.
 */
export function serverData(opts: {
  role: "owner" | "staff" | null;
  tables?: Record<string, Row[]>;
  failTables?: string[];
}) {
  const readLog: Array<{ table: string; filters: Array<[string, unknown]> }> =
    [];
  mockFrom.mockImplementation((table: string) => {
    const filters: Array<[string, unknown]> = [];
    let inCol: string | null = null;
    let inVals: unknown[] = [];
    const rows = (): Row[] =>
      table === "shop_members"
        ? opts.role
          ? [{ shop_id: SHOP, role: opts.role }]
          : []
        : (opts.tables?.[table] ?? []);
    const result = () =>
      rows().filter(
        (r) =>
          filters.every(([k, v]) => k === "user_id" || r[k] === v) &&
          (inCol === null || inVals.includes(r[inCol])),
      );
    const settle = () => {
      readLog.push({ table, filters: [...filters] });
      return opts.failTables?.includes(table)
        ? { data: null, error: { message: "boom" } }
        : { data: result(), error: null };
    };
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        inCol = col;
        inVals = vals;
        return builder;
      },
      maybeSingle: async () => ({
        data: result()[0] ?? null,
        error: null,
      }),
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve(settle()).then(ok, ko),
    };
    return builder;
  });
  return { readLog };
}

/** Everything an owner needs to approve: A is a verified owner of SHOP. */
export function asOwner(
  tables: Record<string, Row[]> = {
    products: [{ id: PRODUCT, shop_id: SHOP }],
    customers: [{ id: CUSTOMER, shop_id: SHOP }],
  },
) {
  session(A, "owner");
  return serverData({ role: "owner", tables });
}
