/**
 * Same-shop LEDGER-KEY squatting (found in the Phase 1b verification).
 *
 * record_sale, void_sale, process_customer_return and transfer_stock write
 * inventory_movements rows with SYSTEM-DERIVED idempotency keys, always with
 *   ON CONFLICT (shop_id, idempotency_key) DO NOTHING:
 *
 *   record_sale              <sale idempotency_key | sale id>:item:<item id>
 *                            <sale idempotency_key | sale id>:ord:<line no>
 *   void_sale                void:<sale id>:<item id>
 *   process_customer_return  return:<return id>
 *   transfer_stock           transfer_out:<transfer id> / transfer_in:<transfer id>
 *
 * record_inventory_movement (and the record_stock_movement wrapper) accepts
 * ANY client-supplied key. A member of the SAME shop who knows a colleague's
 * pending ids can therefore claim the derived key first. The colleague's
 * operation then still applies its stock change but its ledger row is
 * silently skipped (DO NOTHING): stock and ledger disagree and the sale / void
 * / return has no audit row.
 *
 * Required: a client cannot claim a system-derived key through
 * record_inventory_movement / record_stock_movement, and everything legitimate
 * (client keys such as adj_<uuid>, same-creator replays, the derived rows of
 * normal operations) keeps working unchanged.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  syncHardeningMigrations,
  assertSyncHardeningLoaded,
  ret,
  ID,
  U_A,
  U_B,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_B,
  P,
  P_B,
  C_A,
  S_A,
  SI_A,
} from "./harness";

/** A second member of shop A (owner): the victim of / the voider in the cases below. */
const U_C = ID(3);

const SCHEMA_FOR_SYNC_RPCS = `
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS payment_method   text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS synced           boolean,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS idempotency_key  text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_number   text;
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS original_price  numeric,
  ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.customer_payments
  ADD COLUMN IF NOT EXISTS note       text,
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
`;

function extractFn(file: string, header: string, endMarker: string): string {
  const src = readMigration(file).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(header);
  const end = src.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`${header} not found in ${file}`);
  return src.slice(start, end + endMarker.length);
}

let db: TestDb;

async function as(
  user: string,
  sql: string,
  params: unknown[],
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(sql, params);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const SALE = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
const MOVE = "SELECT public.record_inventory_movement($1::jsonb) AS id";
const STOCK_MOVE = "SELECT public.record_stock_movement($1::jsonb) AS id";
const RETURN = "SELECT public.process_customer_return($1::jsonb) AS id";
const VOID = "SELECT public.void_sale($1::uuid, $2::uuid)::text AS id";

const sale = (o: Record<string, unknown>) =>
  JSON.stringify({
    total_amount: 100,
    amount_paid: 100,
    payment_method: "cash",
    shop_id: SHOP_A,
    ...o,
  });
const line = (o: Record<string, unknown> = {}) =>
  JSON.stringify([
    { product_id: P, room_id: R_FRONT, quantity: 1, unit_price: 100, ...o },
  ]);
/** A client trying to take a derived key through the movement RPC. */
const claim = (key: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    shop_id: SHOP_A,
    product_id: P,
    location_id: R_FRONT,
    movement_type: "ADJUSTMENT_IN",
    quantity: 1,
    idempotency_key: key,
    ...extra,
  });

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const productQty = () =>
  num(`SELECT quantity AS n FROM public.products WHERE id = '${P}'`);
/** Ledger rows of one type that belong to one reference (sale / return). */
const ledger = (ref: string, type: string) =>
  num(
    `SELECT count(*) AS n FROM public.inventory_movements
      WHERE reference_id = '${ref}' AND movement_type = '${type}'`,
  );
const ledgerKey = async (ref: string, type: string) =>
  (
    await db.one<{ k: string | null }>(
      `SELECT idempotency_key AS k FROM public.inventory_movements
        WHERE reference_id = '${ref}' AND movement_type = '${type}' LIMIT 1`,
    )
  )?.k;

const RESERVED = /reserved/i;

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  await db.exec(
    extractFn(
      "018_rpc_security_refactor.sql",
      "CREATE OR REPLACE FUNCTION public.record_customer_payment(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  await db.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  await db.exec(
    extractFn(
      "20261008130000_inventory_movements_ledger.sql",
      "CREATE OR REPLACE FUNCTION public.record_stock_movement(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await assertSyncHardeningLoaded(db);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');`,
  );
});
afterAll(async () => db?.close());

// ─── The attack: the squatter (staff U_A) strikes first, the owner U_C syncs ──

describe("same-shop ledger-key squatting is refused, and the victim keeps a ledger row", () => {
  it("record_sale line with a client item id: <sale id>:item:<item id>", async () => {
    const sid = ID(3100);
    const iid = ID(3101);
    const stolen = await as(U_A, MOVE, [claim(`${sid}:item:${iid}`)]);
    const victim = await as(U_C, SALE, [sale({ id: sid }), line({ id: iid })]);
    expect(victim, JSON.stringify(victim)).toEqual({ id: sid });
    // Impact check first: the victim's sale must have its own SALE ledger row.
    expect(await ledger(sid, "SALE")).toBe(1);
    expect(stolen.error, JSON.stringify(stolen)).toMatch(RESERVED);
  });

  it("record_sale line with a client sale key: <idempotency_key>:item:<item id>", async () => {
    const sid = ID(3110);
    const iid = ID(3111);
    const stolen = await as(U_A, MOVE, [claim(`sale-key-3110:item:${iid}`)]);
    const victim = await as(U_C, SALE, [
      sale({ id: sid, idempotency_key: "sale-key-3110" }),
      line({ id: iid }),
    ]);
    expect(victim, JSON.stringify(victim)).toEqual({ id: sid });
    expect(await ledger(sid, "SALE")).toBe(1);
    expect(stolen.error, JSON.stringify(stolen)).toMatch(RESERVED);
  });

  it("record_sale line WITHOUT an item id: <sale id>:ord:<line number>", async () => {
    const sid = ID(3120);
    const stolen = await as(U_A, MOVE, [claim(`${sid}:ord:1`)]);
    const victim = await as(U_C, SALE, [sale({ id: sid }), line()]);
    expect(victim, JSON.stringify(victim)).toEqual({ id: sid });
    expect(await ledger(sid, "SALE")).toBe(1);
    expect(stolen.error, JSON.stringify(stolen)).toMatch(RESERVED);
  });

  it("process_customer_return: return:<return id>", async () => {
    const rid = ID(3130);
    const stolen = await as(U_A, MOVE, [claim(`return:${rid}`)]);
    const victim = await as(U_C, RETURN, [
      JSON.stringify(ret({ id: rid, room_id: R_FRONT, quantity: 1 })),
    ]);
    expect(victim, JSON.stringify(victim)).toEqual({ id: rid });
    expect(await ledger(rid, "RETURN")).toBe(1);
    expect(stolen.error, JSON.stringify(stolen)).toMatch(RESERVED);
  });

  it("void_sale: void:<sale id>:<item id>", async () => {
    const sid = ID(3140);
    const iid = ID(3141);
    expect(await as(U_A, SALE, [sale({ id: sid }), line({ id: iid })])).toEqual(
      { id: sid },
    );
    const stolen = await as(U_A, MOVE, [claim(`void:${sid}:${iid}`)]);
    const voided = await as(U_C, VOID, [sid, SHOP_A]);
    expect(voided.error, JSON.stringify(voided)).toBeUndefined();
    expect(await ledger(sid, "SALE_VOID")).toBe(1);
    expect(stolen.error, JSON.stringify(stolen)).toMatch(RESERVED);
  });

  it("record_sale ITSELF: an attacker sale whose own idempotency_key is the victim's sale id derives the victim's ledger key", async () => {
    const sid = ID(3180); // the victim's key-less sale (legacy payload: no item ids)
    const attacker = await as(U_A, SALE, [
      sale({ id: ID(3182), idempotency_key: sid }),
      line(), // no client item id: derived key <sale key>:ord:1
    ]);
    expect(attacker.error, JSON.stringify(attacker)).toBeUndefined(); // it is a plain, valid sale
    const qBefore = await productQty();
    const victim = await as(U_C, SALE, [sale({ id: sid }), line()]);
    // The victim must be refused visibly OR have its own ledger row,
    // never success without a ledger row.
    if (victim.error) {
      expect(victim.error).toMatch(/^Sync conflict: /);
      expect(await productQty()).toBe(qBefore); // rolled back: no stock change
      expect(
        await num(`SELECT count(*) AS n FROM public.sales WHERE id = '${sid}'`),
      ).toBe(0);
    } else {
      expect(victim).toEqual({ id: sid });
      expect(await ledger(sid, "SALE")).toBe(1);
    }
  });

  it.each([
    ["transfer_out", `transfer_out:${ID(3150)}`],
    ["transfer_in", `transfer_in:${ID(3151)}`],
  ])("transfer_stock key (%s) cannot be claimed", async (_n, key) => {
    const r = await as(U_A, MOVE, [claim(key)]);
    expect(r.error, JSON.stringify(r)).toMatch(RESERVED);
  });

  it("the legacy wrapper record_stock_movement cannot be used to claim one either", async () => {
    const rid = ID(3160);
    const r = await as(U_A, STOCK_MOVE, [
      JSON.stringify({
        shop_id: SHOP_A,
        product_id: P,
        type: "IN",
        delta: 1,
        reason: "adjustment",
        idempotency_key: `return:${rid}`,
      }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(RESERVED);
  });

  it("a refused claim changes nothing (no stock, no ledger row)", async () => {
    const q0 = await productQty();
    const l0 = await num(
      `SELECT count(*) AS n FROM public.inventory_movements`,
    );
    const r = await as(U_A, MOVE, [claim(`${ID(3170)}:ord:1`)]);
    expect(r.error, JSON.stringify(r)).toMatch(RESERVED);
    expect(await productQty()).toBe(q0);
    expect(
      await num(`SELECT count(*) AS n FROM public.inventory_movements`),
    ).toBe(l0);
  });
});

// ─── Legitimate behaviour is preserved ────────────────────────────────────────

describe("legitimate retries and existing ledger behaviour are unchanged", () => {
  it("a normal sale still writes exactly one SALE row per line with the derived key", async () => {
    const sid = ID(3200);
    const iid = ID(3201);
    expect(await as(U_A, SALE, [sale({ id: sid }), line({ id: iid })])).toEqual(
      { id: sid },
    );
    expect(await ledger(sid, "SALE")).toBe(1);
    expect(await ledgerKey(sid, "SALE")).toBe(`${sid}:item:${iid}`);
    // creator replay: returns the original id, no second row, no second deduction
    const q = await productQty();
    expect(await as(U_A, SALE, [sale({ id: sid }), line({ id: iid })])).toEqual(
      { id: sid },
    );
    expect(await ledger(sid, "SALE")).toBe(1);
    expect(await productQty()).toBe(q);
  });

  it("a normal return still writes return:<id> once, and its replay is idempotent", async () => {
    const rid = ID(3210);
    const payload = JSON.stringify(
      ret({ id: rid, room_id: R_FRONT, quantity: 1 }),
    );
    expect(await as(U_A, RETURN, [payload])).toEqual({ id: rid });
    expect(await ledgerKey(rid, "RETURN")).toBe(`return:${rid}`);
    expect(await as(U_A, RETURN, [payload])).toEqual({ id: rid });
    expect(await ledger(rid, "RETURN")).toBe(1);
  });

  it("a normal void still writes void:<sale>:<item>", async () => {
    const sid = ID(3220);
    const iid = ID(3221);
    await as(U_A, SALE, [sale({ id: sid }), line({ id: iid })]);
    const v = await as(U_C, VOID, [sid, SHOP_A]);
    expect(v.error, JSON.stringify(v)).toBeUndefined();
    expect(await ledgerKey(sid, "SALE_VOID")).toBe(`void:${sid}:${iid}`);
  });

  it.each([
    ["adj_<uuid> (the app's own key)", `adj_${ID(3230)}`],
    ["a bare command uuid (the sync queue's key)", ID(3231)],
    ["free text", "restock-march-2026"],
    ["contains but does not start with a reserved word", "my-return:policy"],
    ["':item' without the uuid suffix", "tyres:item:big"],
    ["':ord' without digits", "tyres:ord:first"],
  ])("a client movement key stays valid and replays: %s", async (_n, key) => {
    const id = crypto.randomUUID();
    const q0 = await productQty();
    const payload = claim(key, { id });
    expect(await as(U_A, MOVE, [payload])).toEqual({ id });
    expect(await productQty()).toBe(q0 + 1);
    expect(await as(U_A, MOVE, [payload])).toEqual({ id }); // replay
    expect(await productQty()).toBe(q0 + 1);
  });

  it("the same-shop creator rule still holds for client keys (no regression of Phase 1b)", async () => {
    const key = "p1b-still-works";
    const idC = crypto.randomUUID();
    expect(await as(U_C, MOVE, [claim(key, { id: idC })])).toEqual({ id: idC });
    const r = await as(U_A, MOVE, [claim(key, { id: crypto.randomUUID() })]);
    expect(r.error, JSON.stringify(r)).toMatch(/^Sync conflict: /);
  });

  it("anchor: the original sale data used above is still intact", async () => {
    expect(
      await num(`SELECT count(*) AS n FROM public.sales WHERE id = '${S_A}'`),
    ).toBe(1);
    expect(
      await num(
        `SELECT count(*) AS n FROM public.sale_items WHERE id = '${SI_A}'`,
      ),
    ).toBe(1);
  });
});

// ─── Every path that derives a ledger key is accounted for ────────────────────

describe("derived ledger-key paths", () => {
  it("a crafted SALE key cannot forge a void: / return: key (suffix shapes differ)", async () => {
    // void:<sale>:<item> and return:<id> never end in :item:<uuid> / :ord:<n>,
    // so no record_sale line can produce them.
    const sid = ID(3400);
    const iid = ID(3401);
    const rid = ID(3410);
    // Attacker sales whose keys try to line up with the victim's keys.
    await as(U_A, SALE, [
      sale({ id: ID(3402), idempotency_key: `void:${sid}` }),
      line(),
    ]);
    await as(U_A, SALE, [
      sale({ id: ID(3403), idempotency_key: `return:${rid}` }),
      line(),
    ]);
    // The victims' void and return still write their own ledger rows.
    expect(await as(U_C, SALE, [sale({ id: sid }), line({ id: iid })])).toEqual(
      { id: sid },
    );
    const v = await as(U_C, VOID, [sid, SHOP_A]);
    expect(v.error, JSON.stringify(v)).toBeUndefined();
    expect(await ledgerKey(sid, "SALE_VOID")).toBe(`void:${sid}:${iid}`);
    expect(
      await as(U_C, RETURN, [
        JSON.stringify(ret({ id: rid, room_id: R_FRONT, quantity: 1 })),
      ]),
    ).toEqual({ id: rid });
    expect(await ledgerKey(rid, "RETURN")).toBe(`return:${rid}`);
  });

  it("only the known functions write inventory_movements (a new writer must be reviewed here)", async () => {
    const writers = await db.query<{ proname: string }>(
      `SELECT DISTINCT p.proname
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.prosrc ILIKE '%INSERT INTO public.inventory_movements%'
        ORDER BY 1`,
    );
    // Derived keys: record_sale (:item: / :ord:), void_sale (void:),
    // process_customer_return (return:), transfer_stock (transfer_out: /
    // transfer_in:). record_inventory_movement takes CLIENT keys and enforces
    // the reserved shapes. Any other name here needs the same analysis.
    expect(writers.map((w) => w.proname)).toEqual([
      "process_customer_return",
      "record_inventory_movement",
      "record_sale",
      "transfer_stock",
      "void_sale",
    ]);
  });

  it("the loaded definitions are the 20261113180000 ones (a later copy of an older body would silently drop the fix)", async () => {
    const rows = await db.query<{ proname: string; ok: boolean }>(
      `SELECT p.proname,
              CASE p.proname
                WHEN 'record_sale' THEN position('ledger key is already used by another operation' in p.prosrc) > 0
                WHEN 'record_inventory_movement' THEN position('reserved for system-generated ledger entries' in p.prosrc) > 0
              END AS ok
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('record_sale', 'record_inventory_movement')`,
    );
    expect(rows.map((r) => [r.proname, r.ok]).sort()).toEqual([
      ["record_inventory_movement", true],
      ["record_sale", true],
    ]);
  });

  it("transfer keys stay reserved in both spellings and cases", async () => {
    for (const key of [
      `transfer_out:${ID(3420)}`,
      `TRANSFER_IN:${ID(3421)}`,
      `Void:${ID(3422)}:${ID(3423)}`,
      `Return:${ID(3424)}`,
    ]) {
      const r = await as(U_A, MOVE, [claim(key)]);
      expect(r.error, key).toMatch(RESERVED);
    }
  });
});

// ─── sale_items.id is a GLOBAL primary key ────────────────────────────────────
//
// An item id already used by ANOTHER sale (same shop or another shop) makes
// record_sale raise the explicit "Sync conflict: this sale item id is already
// used by another sale" (23505 + DETAIL 'sync_conflict', migration
// 20261117120000_sale_item_id_conflict.sql). Full coverage of the error shape
// and the rollback is in saleItemIdConflict.db.test.ts; here it is pinned in
// the context of the ledger-key work:
//   * the failure is ATOMIC: no sale row, no stock change, no customer
//     balance change, no ledger / stock_movements rows for the failed sale;
//   * the other sale (the first user of the id) is untouched;
//   * a legitimate replay of an APPLIED sale never reaches the insert (it
//     returns at the id / key checks), so the PK cannot break real retries;
//   * the collision is permanent while the first sale exists (voiding keeps
//     its items), but the same sale id succeeds at once with fresh item ids.

describe("sale_items global primary key collision", () => {
  const PK =
    /^Sync conflict: this sale item id is already used by another sale\./;

  async function counts(sid: string) {
    return {
      qty: await productQty(),
      bal: await num(
        `SELECT balance AS n FROM public.customers WHERE id = '${C_A}'`,
      ),
      sale: await num(
        `SELECT count(*) AS n FROM public.sales WHERE id = '${sid}'`,
      ),
      ledger: await num(
        `SELECT count(*) AS n FROM public.inventory_movements WHERE reference_id = '${sid}'`,
      ),
      stockMv: await num(`SELECT count(*) AS n FROM public.stock_movements`),
      items: await num(`SELECT count(*) AS n FROM public.sale_items`),
    };
  }

  it("fails atomically for a same-shop collision and leaves the first sale untouched", async () => {
    const iid = ID(3500);
    const first = await as(U_A, SALE, [
      sale({ id: ID(3501), total_amount: 100, amount_paid: 100 }),
      line({ id: iid }),
    ]);
    expect(first).toEqual({ id: ID(3501) });

    const victimSale = ID(3502);
    const before = await counts(victimSale);
    // a CREDIT sale, so the customer balance would move if anything leaked
    const r = await as(U_C, SALE, [
      sale({
        id: victimSale,
        customer_id: C_A,
        total_amount: 300,
        amount_paid: 0,
      }),
      line({ id: iid, unit_price: 300 }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(PK);
    expect(await counts(victimSale)).toEqual(before); // nothing leaked
    expect(await ledger(ID(3501), "SALE")).toBe(1); // first sale intact
  });

  it("fails the same way across shops (the key is global)", async () => {
    const iid = ID(3510);
    expect(
      await as(U_A, SALE, [sale({ id: ID(3511) }), line({ id: iid })]),
    ).toEqual({ id: ID(3511) });
    // U_B owns shop B (its own product / room)
    const r = await as(U_B, SALE, [
      sale({ id: ID(3512), shop_id: SHOP_B }),
      line({ id: iid, product_id: P_B, room_id: R_B }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(PK);
    expect(
      await num(
        `SELECT count(*) AS n FROM public.sales WHERE id = '${ID(3512)}'`,
      ),
    ).toBe(0);
  });

  it("never breaks a legitimate replay of an applied sale (it returns before the insert)", async () => {
    const sid = ID(3520);
    const iid = ID(3521);
    const payload = [sale({ id: sid }), line({ id: iid })] as [string, string];
    expect(await as(U_A, SALE, payload)).toEqual({ id: sid });
    const c = await counts(sid);
    for (let i = 0; i < 3; i++) {
      expect(await as(U_A, SALE, payload)).toEqual({ id: sid });
    }
    expect(await counts(sid)).toEqual(c);
  });

  it("stays blocked while the first sale exists, even after it is voided; fresh item ids succeed immediately", async () => {
    const iid = ID(3530);
    expect(
      await as(U_A, SALE, [sale({ id: ID(3531) }), line({ id: iid })]),
    ).toEqual({ id: ID(3531) });
    const blocked = [sale({ id: ID(3532) }), line({ id: iid })] as [
      string,
      string,
    ];
    expect((await as(U_C, SALE, blocked)).error).toMatch(PK);
    const v = await as(U_C, VOID, [ID(3531), SHOP_A]);
    expect(v.error, JSON.stringify(v)).toBeUndefined();
    expect((await as(U_C, SALE, blocked)).error).toMatch(PK); // still blocked

    // Same sale id, fresh item id: nothing was left behind, so it works.
    expect(
      await as(U_C, SALE, [sale({ id: ID(3532) }), line({ id: ID(3533) })]),
    ).toEqual({ id: ID(3532) });
    expect(await ledger(ID(3532), "SALE")).toBe(1);
  });
});
