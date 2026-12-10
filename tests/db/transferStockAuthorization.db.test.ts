/**
 * transfer_stock: authorization before disclosure, shop scope, and
 * creator-scoped idempotent replay.
 *
 * Before (20261107190000 as first written):
 *   * the source product was looked up, and ROW-LOCKED, by id alone, and the
 *     "archived" check ran, before the caller's membership was checked: a
 *     non-member could tell whether another shop's product id exists and
 *     whether it is archived ("Source product not found" vs "Cannot transfer
 *     an archived product" vs "Not authorized for source shop");
 *   * an existing transfer id was an idempotent success for ANY member of the
 *     source shop, so a colleague who used a pending id first made the real
 *     transfer report success without being made (the Phase 1b problem).
 *
 * Now: the caller is authorized against the source product's shop first (a
 * missing product and a foreign product give the same error); an existing id is
 * a replay only for the same shop AND the same creator, otherwise a
 * "Sync conflict:" error (23505, a permanent failure on the client); the
 * source-shop inventory_levels lookups are scoped to that shop.
 *
 * Function body under test: 20261107190000 (loaded by featureMigrations()) as
 * replaced by 20261130120000_block_cross_shop_stock_transfers.sql, which makes
 * transfers same-shop only: being a member of both shops no longer lets anyone
 * move stock between them (see crossShopTransferBlock.db.test.ts for the full
 * attack matrix on the real migration chain).
 * PGlite has ONE connection: nothing here proves behaviour under real
 * concurrent transfers.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  ID,
  U_A,
  U_B,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_BACK,
  R_B,
  P,
  P_B,
  P_NOROOM,
} from "./harness";

/** A second member (owner) of shop A. */
const U_C = ID(3);
/** A member of BOTH shops: used to prove membership of both is NOT enough. */
const U_D = ID(5);

/** Makes transfer_stock same-shop only (loaded after the feature migrations). */
const SAME_SHOP_FIX = "20261130120000_block_cross_shop_stock_transfers.sql";

/** An archived product of shop A, and a product we delete mid-test. */
const P_ARCH = ID(3100);
const P_DEL = ID(3101);
/** A second room of shop B, so shop B can make a same-shop move of its own. */
const R_B2 = ID(3110);

const NOT_FOUND = "Source product not found";
const CONFLICT = /^Sync conflict: /;

/** What the shared PGlite baseline lacks for transfers (same keys as production). */
const SCHEMA = `
ALTER TABLE public.products ALTER COLUMN id SET DEFAULT gen_random_uuid();
CREATE TABLE public.stock_transfers (
  id             uuid PRIMARY KEY,
  from_shop_id   uuid NOT NULL,
  to_shop_id     uuid NOT NULL,
  from_room_id   uuid,
  to_room_id     uuid,
  user_id        uuid NOT NULL,
  reason         text,
  transfer_date  timestamptz,
  from_shop_name text,
  to_shop_name   text,
  from_room_name text,
  to_room_name   text,
  created_at     timestamptz DEFAULT now()
);
CREATE TABLE public.stock_transfer_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     uuid REFERENCES public.stock_transfers ON DELETE CASCADE,
  product_id      uuid,
  variant_id      uuid,
  dest_product_id uuid,
  dest_variant_id uuid,
  quantity        integer,
  product_name    text,
  variant_size    text,
  sku             text
);
CREATE TABLE public.shop_notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id    uuid NOT NULL,
  title      text NOT NULL,
  message    text NOT NULL,
  is_read    boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

let db: TestDb;

interface Args {
  product?: string;
  from?: string | null;
  destShop?: string;
  destRoom?: string;
  qty?: number;
  variant?: string | null;
}

/** Run transfer_stock as `user` (null = anon); returns the result or the error. */
async function transfer(
  user: string | null,
  id: string,
  a: Args = {},
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(
      `SELECT public.transfer_stock(
         p_transfer_id => $1::uuid, p_source_product_id => $2::uuid,
         p_variant_id => $3::uuid, p_from_room_id => $4::uuid,
         p_dest_shop_id => $5::uuid, p_dest_room_id => $6::uuid,
         p_quantity => $7::integer, p_reason => 'test', p_transfer_date => NULL
       ) AS id`,
      [
        id,
        a.product ?? P,
        a.variant ?? null,
        a.from === undefined ? R_FRONT : a.from,
        a.destShop ?? SHOP_A,
        a.destRoom ?? R_BACK,
        a.qty ?? 1,
      ],
    );
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);

/** Everything a refused or replayed call must leave untouched. */
async function state() {
  return {
    transfers: await num("SELECT count(*) AS n FROM public.stock_transfers"),
    items: await num("SELECT count(*) AS n FROM public.stock_transfer_items"),
    ledger: await num("SELECT count(*) AS n FROM public.inventory_movements"),
    products: await num("SELECT count(*) AS n FROM public.products"),
    notifications: await num(
      "SELECT count(*) AS n FROM public.shop_notifications",
    ),
    pTotal: await num(
      `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
    ),
    levels: await db.query(
      "SELECT shop_id, room_id, product_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id, quantity",
    ),
  };
}

const level = (product: string, room: string) =>
  num(
    `SELECT COALESCE(sum(quantity), 0) AS n FROM public.inventory_levels
      WHERE product_id = '${product}' AND room_id = '${room}'`,
  );

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA);
  // After SCHEMA: the fix's preconditions require the transfer tables to exist.
  await db.exec(readMigration(SAME_SHOP_FIX).sql);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}'), ('${U_D}');
     INSERT INTO public.shop_members VALUES
       ('${SHOP_A}', '${U_C}', 'owner'),
       ('${SHOP_A}', '${U_D}', 'owner'),
       ('${SHOP_B}', '${U_D}', 'owner');
     INSERT INTO public.products (id, shop_id, room_id, name, quantity, is_archived)
       VALUES ('${P_ARCH}', '${SHOP_A}', '${R_FRONT}', 'Archived tyre', 4, true);
     INSERT INTO public.products (id, shop_id, room_id, name, quantity)
       VALUES ('${P_DEL}', '${SHOP_A}', '${R_FRONT}', 'Doomed tyre', 4);
     INSERT INTO public.rooms VALUES ('${R_B2}', '${SHOP_B}', 'B-room-2');`,
  );
});
afterAll(async () => db?.close());

// ─── authorization comes before disclosure ────────────────────────────────────

describe("a caller who is not a member of the source shop learns nothing", () => {
  const foreign = () =>
    transfer(U_B, ID(3200), {
      product: P,
      destShop: SHOP_B,
      destRoom: R_B,
      from: R_FRONT,
    });

  it("another shop's product: 'Source product not found', nothing moves or is created", async () => {
    const before = await state();
    const r = await foreign();
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });

  it("another shop's ARCHIVED product gives the same error, not the archived message", async () => {
    const before = await state();
    const r = await transfer(U_B, ID(3201), {
      product: P_ARCH,
      destShop: SHOP_B,
      destRoom: R_B,
      from: R_FRONT,
    });
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });

  it("a product that does not exist gives exactly the same error as a foreign one", async () => {
    const missing = await transfer(U_B, ID(3202), {
      product: ID(3999),
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(missing.error).toBe((await foreign()).error);
    expect(missing.error).toBe(NOT_FOUND);
  });

  it("a member of the source shop still sees the archived-product message", async () => {
    const r = await transfer(U_A, ID(3203), { product: P_ARCH });
    expect(r.error, JSON.stringify(r)).toBe(
      "Cannot transfer an archived product",
    );
  });

  it("a member of the source shop who is not a member of the destination shop is refused", async () => {
    const before = await state();
    const r = await transfer(U_A, ID(3204), {
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(r.error, JSON.stringify(r)).toBe(
      "Not authorized for destination shop",
    );
    expect(await state()).toEqual(before);
  });

  it("anonymous execution is denied at the privilege check", async () => {
    const before = await state();
    const r = await transfer(null, ID(3205));
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function transfer_stock/i,
    );
    expect(await state()).toEqual(before);
  });
});

// ─── creator-scoped replay ────────────────────────────────────────────────────

describe("an existing transfer id is a replay only for the same shop and creator", () => {
  const T1 = ID(3300);

  it("the creator's first call transfers; replaying it returns the same result and changes nothing", async () => {
    const front = await level(P, R_FRONT);
    const back = await level(P, R_BACK);
    expect(await transfer(U_A, T1)).toEqual({ id: P });
    expect(await level(P, R_FRONT)).toBe(front - 1);
    expect(await level(P, R_BACK)).toBe(back + 1);
    expect(
      await db.one<{ user_id: string }>(
        `SELECT user_id FROM public.stock_transfers WHERE id = '${T1}'`,
      ),
    ).toEqual({ user_id: U_A });

    const after = await state();
    expect(await transfer(U_A, T1)).toEqual({ id: P });
    expect(await state()).toEqual(after);
  });

  it("another member of the SAME shop using that id is a conflict, and nothing moves", async () => {
    const after = await state();
    const r = await transfer(U_C, T1);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    // even for a different product of the same shop
    const r2 = await transfer(U_C, T1, {
      product: P_NOROOM,
      from: R_BACK,
      destRoom: R_FRONT,
    });
    expect(r2.error, JSON.stringify(r2)).toMatch(CONFLICT);
    expect(await state()).toEqual(after);
  });

  it("a member of ANOTHER shop using that id for their own product is a conflict", async () => {
    const after = await state();
    const r = await transfer(U_B, T1, {
      product: P_B,
      from: R_B,
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await state()).toEqual(after);
  });

  it("a non-member who reuses that id for the foreign product gets the plain not-found error (no id oracle)", async () => {
    const after = await state();
    const r = await transfer(U_B, T1, {
      product: P,
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(after);
  });

  it("the other member's own, different transfer id works normally", async () => {
    const front = await level(P, R_FRONT);
    expect(await transfer(U_C, ID(3301))).toEqual({ id: P });
    expect(await level(P, R_FRONT)).toBe(front - 1);
  });

  it("the creator can still replay an applied transfer after its product was deleted; nobody else can", async () => {
    const T2 = ID(3302);
    expect(await transfer(U_A, T2, { product: P_DEL, qty: 2 })).toEqual({
      id: P_DEL,
    });
    await db.asAdmin();
    await db.exec(`DELETE FROM public.products WHERE id = '${P_DEL}'`);
    const after = await state();

    const replay = await transfer(U_A, T2, { product: P_DEL, qty: 2 });
    expect(replay.error, JSON.stringify(replay)).toBeUndefined();
    const other = await transfer(U_C, T2, { product: P_DEL, qty: 2 });
    expect(other.error, JSON.stringify(other)).toBe(NOT_FOUND);
    expect(await state()).toEqual(after);
  });
});

// ─── legitimate transfers keep working ────────────────────────────────────────

describe("legitimate transfers are unchanged", () => {
  it("a same-shop move by shop staff moves the room levels and writes the paired ledger rows", async () => {
    const id = ID(3400);
    const front = await level(P, R_FRONT);
    const back = await level(P, R_BACK);
    const ledger = await num(
      "SELECT count(*) AS n FROM public.inventory_movements",
    );
    expect(await transfer(U_A, id, { qty: 2 })).toEqual({ id: P });
    expect(await level(P, R_FRONT)).toBe(front - 2);
    expect(await level(P, R_BACK)).toBe(back + 2);
    expect(
      await num("SELECT count(*) AS n FROM public.inventory_movements"),
    ).toBe(ledger + 2);
    expect(
      await db.query(
        `SELECT movement_type, quantity, performed_by FROM public.inventory_movements
          WHERE reference_id = '${id}' ORDER BY movement_type`,
      ),
    ).toEqual([
      { movement_type: "TRANSFER_IN", quantity: 2, performed_by: U_A },
      { movement_type: "TRANSFER_OUT", quantity: -2, performed_by: U_A },
    ]);
  });

  it("a member of BOTH shops can no longer move stock between them (same-shop only)", async () => {
    // Previously this succeeded and credited a product in the destination shop:
    // the hole a staff member used by creating their own second shop.
    const before = await state();
    const r = await transfer(U_D, ID(3401), {
      destShop: SHOP_B,
      destRoom: R_B,
      qty: 1,
    });
    expect(r.error, JSON.stringify(r)).toBe(
      "Not authorized for destination shop",
    );
    expect(await state()).toEqual(before);
    // and they can still move it between rooms of the shop the product is in
    expect((await transfer(U_D, ID(3407), { qty: 1 })).error).toBeUndefined();
  });

  it("room and stock rules are unchanged", async () => {
    expect((await transfer(U_A, ID(3402), { from: R_B })).error).toBe(
      "Source location does not belong to the source shop",
    );
    expect((await transfer(U_A, ID(3403), { destRoom: R_B })).error).toBe(
      "Destination location does not belong to the destination shop",
    );
    expect((await transfer(U_A, ID(3404), { qty: 100000 })).error).toMatch(
      /^Insufficient stock in "Front" \(available: \d+\)$/,
    );
    expect(
      (await transfer(U_A, ID(3405), { from: R_FRONT, destRoom: R_FRONT }))
        .error,
    ).toBe("Source and destination location are the same");
  });

  it("shop B's own member can transfer within shop B", async () => {
    const id = ID(3406);
    const inB = await level(P_B, R_B);
    expect(
      await transfer(U_B, id, {
        product: P_B,
        from: R_B,
        destShop: SHOP_B,
        destRoom: R_B2,
        qty: 2,
      }),
    ).toEqual({ id: P_B });
    expect(await level(P_B, R_B)).toBe(inB - 2);
    expect(await level(P_B, R_B2)).toBe(2);
  });
});
