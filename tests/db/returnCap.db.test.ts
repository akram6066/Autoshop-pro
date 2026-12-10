/**
 * 20261107200000_cap_customer_returns.sql — executed on PostgreSQL 16 (PGlite).
 *
 * Decisions under test:
 *   1. sale_items.returned_quantity is database-enforced; cumulative returns
 *      can never exceed the sold quantity.
 *   2. void_sale is blocked once any item of the sale has been returned
 *      (and returns are blocked once the sale is voided).
 *   3. process_customer_return requires sale_id and sale_item_id.
 *   4. Delivered as a new, separately ordered, transactional migration that
 *      also works on top of an environment where the original draft ran.
 *
 * PGlite is single-connection, so truly parallel transactions cannot be run
 * here. Concurrency safety is covered by (a) asserting the lock acquisition
 * order of the deployed function definitions and (b) the sequential race
 * outcomes (return-then-void, void-then-return, duplicate replays). See the
 * pre-staging report for what still needs a multi-connection run.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  TestDb,
  type Migration,
  hardenedFeatureMigrations,
  assertSyncHardeningLoaded,
  originalDraft,
  readMigration,
  callReturn,
  callVoid,
  ret,
  RETURNS_MIGRATION,
  ROOM_MIGRATION,
  CAP_MIGRATION,
  ID,
  U_A,
  SHOP_A,
  R_FRONT,
  P,
  C_A,
  S_A,
  SI_A,
  S_CAP,
  SI_CAP,
} from "./harness";

const str = (v: unknown) => JSON.stringify(v);

/** A return against the dedicated 2-unit line SI_CAP (unit price 150). */
const capReturn = (
  id: number,
  quantity: number,
  extra: Record<string, unknown> = {},
) =>
  ret({
    id: ID(id),
    sale_id: S_CAP,
    sale_item_id: SI_CAP,
    quantity,
    room_id: R_FRONT,
    ...extra,
  });

interface State {
  total: number;
  front: number;
  counter: number;
  returns: number;
  stock_mv: number;
  ledger: number;
  balance: string;
  cap_status: string;
}

function state(db: TestDb): Promise<State> {
  return db.one<State>(
    `SELECT
       (SELECT quantity FROM public.products WHERE id = '${P}') AS total,
       (SELECT quantity FROM public.inventory_levels
         WHERE product_id = '${P}' AND room_id = '${R_FRONT}' AND variant_id IS NULL) AS front,
       (SELECT returned_quantity FROM public.sale_items WHERE id = '${SI_CAP}') AS counter,
       (SELECT count(*)::int FROM public.customer_returns) AS returns,
       (SELECT count(*)::int FROM public.stock_movements) AS stock_mv,
       (SELECT count(*)::int FROM public.inventory_movements) AS ledger,
       (SELECT balance::text FROM public.customers WHERE id = '${C_A}') AS balance,
       (SELECT status FROM public.sales WHERE id = '${S_CAP}') AS cap_status`,
  );
}

async function asOwner(db: TestDb): Promise<void> {
  await db.asAdmin();
  await db.exec(
    `UPDATE public.shop_members SET role = 'owner' WHERE user_id = '${U_A}'`,
  );
  await db.asUser(U_A);
}

let db: TestDb;
/** Default: the deployed history (feature migrations + sync hardening). */
async function fresh(migrations: Migration[] = hardenedFeatureMigrations()) {
  db = await TestDb.create(migrations);
}
afterEach(async () => {
  await db?.close();
});

describe("deployed definitions", () => {
  beforeEach(() => fresh());
  it("the default history loads the hardened (20261113170000) sync RPCs", async () => {
    await assertSyncHardeningLoaded(db);
  });
});

// ─── Decision 1: returned_quantity cap ───────────────────────────────────────

describe("decision 1 — cumulative returns cannot exceed the sold quantity", () => {
  beforeEach(() => fresh());

  it("exact-quantity return of the whole line succeeds and is counted once", async () => {
    const b = await state(db);
    await db.asUser(U_A);
    const r = await callReturn(db, capReturn(600, 2));
    const a = await state(db);
    expect(r.id, str(r)).toBe(ID(600));
    expect(a.counter).toBe(2);
    expect(a.total - b.total).toBe(2);
    expect(a.front - b.front).toBe(2);
    expect(Number(a.balance) - Number(b.balance)).toBe(300);
    expect([
      a.returns - b.returns,
      a.stock_mv - b.stock_mv,
      a.ledger - b.ledger,
    ]).toEqual([1, 1, 1]);
  });

  it("cumulative over-return is rejected once the line is used up, with no side effects", async () => {
    await db.asUser(U_A);
    expect((await callReturn(db, capReturn(601, 1))).id).toBe(ID(601));
    await db.asUser(U_A);
    expect((await callReturn(db, capReturn(602, 1))).id).toBe(ID(602));
    const b = await state(db);
    await db.asUser(U_A);
    const r = await callReturn(db, capReturn(603, 1));
    const a = await state(db);
    expect(r.error ?? "", str(r)).toMatch(
      /only 0 of 2 units are still returnable/i,
    );
    expect(a, "failed return changed stock/credit/counter/ledger").toEqual(b);
  });

  it("a partial return followed by an over-return reports what is left", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(604, 1));
    const b = await state(db);
    await db.asUser(U_A);
    const r = await callReturn(db, capReturn(605, 2));
    expect(r.error ?? "").toMatch(/only 1 of 2 units are still returnable/i);
    expect(await state(db)).toEqual(b);
  });

  it("a single return larger than the sale is rejected with no side effects", async () => {
    const b = await state(db);
    await db.asUser(U_A);
    const r = await callReturn(db, capReturn(606, 3));
    expect(r.error ?? "").toMatch(/only 2 of 2 units are still returnable/i);
    expect(await state(db)).toEqual(b);
  });

  it("the CHECK constraint is a backstop against any writer that bypasses the RPC", async () => {
    await db.asAdmin();
    const over = await db.tryExec(
      `UPDATE public.sale_items SET returned_quantity = 3 WHERE id = '${SI_CAP}'`,
    );
    const neg = await db.tryExec(
      `UPDATE public.sale_items SET returned_quantity = -1 WHERE id = '${SI_CAP}'`,
    );
    expect(over ?? "").toMatch(/chk_sale_items_returned_quantity/);
    expect(neg ?? "").toMatch(/chk_sale_items_returned_quantity/);
  });

  it("clients cannot write the counter directly", async () => {
    await db.asUser(U_A);
    const err = await db.tryExec(
      `UPDATE public.sale_items SET returned_quantity = 0 WHERE id = '${SI_CAP}'`,
    );
    expect(err ?? "").toMatch(/permission denied/i);
  });

  it("return row, counter, stock, credit and ledger are atomic: a late failure rolls all back", async () => {
    await db.asAdmin();
    await db.exec(`
      CREATE FUNCTION public.zz_fail() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected failure after stock update'; END $$;
      CREATE TRIGGER zz_fail AFTER INSERT ON public.stock_movements
        FOR EACH ROW EXECUTE FUNCTION public.zz_fail();`);
    const b = await state(db);
    await db.asUser(U_A);
    const r = await callReturn(db, capReturn(607, 1));
    const a = await state(db);
    await db.asAdmin();
    await db.exec(
      `DROP TRIGGER zz_fail ON public.stock_movements; DROP FUNCTION public.zz_fail();`,
    );
    expect(r.error ?? "").toMatch(/injected failure/);
    expect(a).toEqual(b);
    const row = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.customer_returns WHERE id = '${ID(607)}'`,
    );
    expect(row.n).toBe(0);
  });
});

// ─── Duplicate requests / offline retries ─────────────────────────────────────

describe("duplicate requests return the original result", () => {
  beforeEach(() => fresh());

  it("retrying an exhausting return by id returns the original id and changes nothing", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(610, 2));
    const b = await state(db);
    await db.asUser(U_A);
    const again = await callReturn(db, capReturn(610, 2));
    expect(again.id, str(again)).toBe(ID(610));
    expect(await state(db)).toEqual(b);
  });

  it("retrying by idempotency_key with a new id returns the ORIGINAL id", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(611, 2, { idempotency_key: "dev-9:ret-1" }));
    const b = await state(db);
    await db.asUser(U_A);
    const again = await callReturn(
      db,
      capReturn(612, 2, { idempotency_key: "dev-9:ret-1" }),
    );
    expect(again.id).toBe(ID(611));
    expect(await state(db)).toEqual(b);
  });

  it("a replay is answered before validation: the SAME request still gets the original id although the line is now used up", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(613, 2)); // exhausts the line: validating it again would now be refused
    await db.asUser(U_A);
    const replay = await callReturn(db, capReturn(613, 2));
    expect(replay.id).toBe(ID(613));
  });

  it("a CHANGED payload under the same id is an explicit idempotency mismatch (20261205100000), and nothing moves", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(613, 2));
    const b = await state(db);
    await db.asUser(U_A);
    const replay = await callReturn(
      db,
      capReturn(613, 99, { sale_item_id: null }),
    );
    expect(replay.id).toBeUndefined();
    expect(replay.error).toMatch(
      /^Idempotency conflict: this return was already processed with different details/,
    );
    expect(await state(db)).toEqual(b);
  });

  it("a LEGACY return (no fingerprint) keeps the old behaviour: a changed/stale payload still gets the original id", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(613, 2));
    await db.asAdmin();
    await db.exec(
      `UPDATE public.customer_returns SET payload_hash = NULL WHERE id = '${ID(613)}'`,
    );
    await db.asUser(U_A);
    const replay = await callReturn(
      db,
      capReturn(613, 99, { sale_item_id: null }),
    );
    expect(replay.id).toBe(ID(613));
  });

  it("a return recorded before this migration (no sale) is still idempotent after upgrading", async () => {
    await db.close();
    await fresh([readMigration(RETURNS_MIGRATION)]);
    await db.asUser(U_A);
    const legacy = await callReturn(
      db,
      ret({
        id: ID(614),
        sale_id: null,
        sale_item_id: null,
        quantity: 1,
        room_id: R_FRONT,
      }),
    );
    expect(legacy.id, str(legacy)).toBe(ID(614));
    await db.asAdmin();
    await db.exec(readMigration(ROOM_MIGRATION).sql);
    await db.exec(readMigration(CAP_MIGRATION).sql);
    const b = await state(db);
    await db.asUser(U_A);
    const replay = await callReturn(
      db,
      ret({
        id: ID(614),
        sale_id: null,
        sale_item_id: null,
        quantity: 1,
        room_id: R_FRONT,
      }),
    );
    expect(replay.id).toBe(ID(614));
    expect(await state(db)).toEqual(b);
  });
});

// ─── Decision 2: returns and voids are mutually exclusive ─────────────────────

describe("decision 2 — void and return cannot both succeed", () => {
  beforeEach(() => fresh());

  it("void-after-return is rejected and changes nothing", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(620, 1));
    await asOwner(db);
    const b = await state(db);
    await db.asUser(U_A);
    const err = await callVoid(db, S_CAP);
    expect(err ?? "").toMatch(
      /Invalid void: items from this sale have been returned/,
    );
    expect(await state(db)).toEqual(b);
    expect(b.cap_status).toBe("completed");
  });

  it("return-after-void is rejected and changes nothing", async () => {
    await asOwner(db);
    expect(await callVoid(db, S_CAP)).toBeNull();
    const b = await state(db);
    expect(b.cap_status).toBe("voided");
    await db.asUser(U_A);
    const r = await callReturn(db, capReturn(621, 1));
    expect(r.error ?? "").toMatch(/Invalid return: this sale has been voided/);
    expect(await state(db)).toEqual(b);
  });

  it("voiding a sale with no returns still restores its stock (unchanged behaviour)", async () => {
    await asOwner(db);
    const b = await state(db);
    expect(await callVoid(db, S_CAP)).toBeNull();
    const a = await state(db);
    expect(a.total - b.total).toBe(2);
    expect(a.cap_status).toBe("voided");
  });

  it("a return on one sale does not block voiding a different sale", async () => {
    await db.asUser(U_A);
    await callReturn(
      db,
      ret({
        id: ID(622),
        sale_id: S_A,
        sale_item_id: SI_A,
        quantity: 1,
        room_id: R_FRONT,
      }),
    );
    await asOwner(db);
    expect(await callVoid(db, S_CAP)).toBeNull();
  });

  it("an offline retry of a return processed before a blocked void still returns the original id", async () => {
    await db.asUser(U_A);
    await callReturn(db, capReturn(623, 1));
    await asOwner(db);
    expect(await callVoid(db, S_CAP)).not.toBeNull();
    await db.asUser(U_A);
    expect((await callReturn(db, capReturn(623, 1))).id).toBe(ID(623));
  });
});

// ─── Decision 3: sale and sale item are required ──────────────────────────────

describe("decision 3 — refunds require sale_id and sale_item_id", () => {
  beforeEach(() => fresh());

  it.each([
    ["sale_item_id", { sale_item_id: null }],
    ["sale_id", { sale_id: null }],
    ["both", { sale_id: null, sale_item_id: null }],
  ])(
    "rejects a return without %s and changes nothing",
    async (_what, missing) => {
      const b = await state(db);
      await db.asUser(U_A);
      const r = await callReturn(db, capReturn(630, 1, missing));
      expect(r.error ?? "").toMatch(
        /Invalid return: select the sale and the sale item/,
      );
      expect(await state(db)).toEqual(b);
    },
  );
});

// ─── Decision 4: new migration, history-safe ──────────────────────────────────

describe("decision 4 — 20261107200000 as a separate, history-safe migration", () => {
  it("back-fills counters from returns recorded before it, then validates the constraint", async () => {
    await fresh([
      readMigration(RETURNS_MIGRATION),
      readMigration(ROOM_MIGRATION),
    ]);
    await db.asUser(U_A);
    await callReturn(db, capReturn(640, 1));
    await db.asAdmin();
    await db.exec(readMigration(CAP_MIGRATION).sql);
    const s = await state(db);
    const c = await db.one<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint WHERE conname = 'chk_sale_items_returned_quantity'`,
    );
    expect(s.counter).toBe(1);
    expect(c.convalidated).toBe(true);
    await db.asUser(U_A);
    expect((await callReturn(db, capReturn(641, 2))).error ?? "").toMatch(
      /only 1 of 2/,
    );
  });

  it("applies over a draft history that already over-returned: keeps data, enforces going forward", async () => {
    await fresh([originalDraft()]);
    await db.asUser(U_A);
    // the draft had no cap: return 5 units of a 2-unit line
    expect((await callReturn(db, capReturn(642, 5))).error).toBeUndefined();
    await db.asAdmin();
    const err = await db.tryExec(
      readMigration(ROOM_MIGRATION).sql + readMigration(CAP_MIGRATION).sql,
    );
    expect(err).toBeNull();
    const s = await state(db);
    const c = await db.one<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint WHERE conname = 'chk_sale_items_returned_quantity'`,
    );
    expect(
      s.counter,
      "historical over-return is back-filled, not rewritten",
    ).toBe(5);
    expect(c.convalidated, "left NOT VALID so the deploy is not blocked").toBe(
      false,
    );
    await db.asUser(U_A);
    expect((await callReturn(db, capReturn(643, 1))).error ?? "").toMatch(
      /only 0 of 2/,
    );
    await asOwner(db);
    expect((await callVoid(db, S_CAP)) ?? "").toMatch(/Invalid void/);
    await db.asUser(U_A);
    expect(
      (
        await callReturn(
          db,
          ret({ id: ID(644), quantity: 1, room_id: R_FRONT }),
        )
      ).id,
    ).toBe(ID(644));
  });
});

// ─── Concurrency-sensitive structure of the deployed functions ───────────────

describe("lock order of the deployed functions (deadlock / race safety)", () => {
  let defs: Record<string, string>;
  beforeEach(async () => {
    await fresh();
    const rows = await db.query<{ proname: string; def: string }>(
      `SELECT proname, pg_get_functiondef(oid) AS def FROM pg_proc
        WHERE proname IN ('process_customer_return', 'void_sale')`,
    );
    defs = Object.fromEntries(rows.map((r) => [r.proname, r.def]));
  });

  const lockAt = (def: string, table: string) => {
    const re = new RegExp(
      `FROM\\s+public\\.${table}\\b[^;]*?FOR\\s+UPDATE`,
      "is",
    );
    const m = re.exec(def);
    return m ? m.index : -1;
  };
  const at = (def: string, re: RegExp) => def.search(re);

  it("process_customer_return locks sales -> sale_items -> products -> product_variants", () => {
    const d = defs.process_customer_return;
    const order = ["sales", "sale_items", "products", "product_variants"].map(
      (t) => lockAt(d, t),
    );
    expect(
      order.every((i) => i >= 0),
      str(order),
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("void_sale locks sales before products and checks returns only after the sale lock", () => {
    const d = defs.void_sale;
    const sale = lockAt(d, "sales");
    expect(sale).toBeGreaterThanOrEqual(0);
    expect(sale).toBeLessThan(lockAt(d, "products"));
    expect(sale).toBeLessThan(at(d, /returned_quantity\s*>\s*0/));
    expect(at(d, /returned_quantity\s*>\s*0/)).toBeLessThan(
      at(d, /SET\s+status\s*=\s*'voided'/),
    );
  });

  it("process_customer_return re-checks idempotency and void status only after the sale lock", () => {
    const d = defs.process_customer_return;
    const sale = lockAt(d, "sales");
    const recheck = d.indexOf("Idempotency re-check under the lock");
    expect(recheck).toBeGreaterThan(sale);
    expect(recheck).toBeLessThan(at(d, /this sale has been voided/));
    expect(at(d, /this sale has been voided/)).toBeLessThan(
      lockAt(d, "sale_items"),
    );
  });

  it("the counter is incremented after the claim and before any stock / credit write", () => {
    const d = defs.process_customer_return;
    const claim = at(d, /INSERT\s+INTO\s+public\.customer_returns/);
    const counter = at(
      d,
      /UPDATE\s+public\.sale_items\s+SET\s+returned_quantity/,
    );
    const firstStock = Math.min(
      at(d, /UPDATE\s+public\.product_variants/),
      at(d, /UPDATE\s+public\.products/),
      at(d, /INSERT\s+INTO\s+public\.stock_movements/),
      at(d, /UPDATE\s+public\.customers/),
    );
    expect(claim).toBeGreaterThan(0);
    expect(claim).toBeLessThan(counter);
    expect(counter).toBeLessThan(firstStock);
  });

  it("both functions run as SECURITY DEFINER with search_path=public, pg_temp", async () => {
    const rows = await db.query<{
      proname: string;
      proconfig: string[] | null;
      prosecdef: boolean;
    }>(
      `SELECT proname, proconfig, prosecdef FROM pg_proc WHERE proname IN ('process_customer_return', 'void_sale')`,
    );
    for (const r of rows) {
      expect(r.prosecdef, r.proname).toBe(true);
      expect(
        (r.proconfig ?? []).some((c) =>
          /^search_path=public, ?pg_temp$/.test(c),
        ),
        r.proname,
      ).toBe(true);
    }
  });

  it("shop isolation still holds for voids (staff of the shop cannot void)", async () => {
    await db.asUser(U_A);
    expect((await callVoid(db, S_CAP, SHOP_A)) ?? "").toMatch(
      /Only shop owners/,
    );
  });
});
