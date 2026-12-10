/**
 * manage_product: room_id must belong to the same shop.
 *
 * Before: manage_product (20261030183000) took p_product.room_id as given. A
 * member of shop A could INSERT or UPDATE a product of shop A whose room_id was
 * a room of shop B; the real trg_products_to_levels trigger then wrote an
 * inventory_levels row of shop A into shop B's room (and an UPDATE could move
 * existing levels there).
 *
 * Fixed in 20261107190000 (section 7, prior definition 20261030183000).
 * featureMigrations() loads that file, so these tests exercise the deployed
 * function body together with the real level-sync triggers.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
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
} from "./harness";

/** A platform admin: not a member of any shop (manage_product lets them in). */
const U_ADMIN = ID(4);

let db: TestDb;

const WRONG_ROOM = "Location does not belong to this shop";
const CALL = "SELECT public.manage_product($1, $2::jsonb) AS id";

const product = (o: Record<string, unknown>) =>
  JSON.stringify({
    shop_id: SHOP_A,
    name: "Tyre 205/55",
    sku: "T-205",
    category: "tires",
    quantity: 0,
    min_stock: 2,
    price: 100,
    size: "205/55R16",
    ...o,
  });

async function call(
  user: string,
  op: string,
  payload: string,
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(CALL, [op, payload]);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const productCount = () => num("SELECT count(*) AS n FROM public.products");
const levelCount = () =>
  num("SELECT count(*) AS n FROM public.inventory_levels");
const levelsInRoom = (room: string) =>
  num(
    `SELECT count(*) AS n FROM public.inventory_levels WHERE room_id = '${room}'`,
  );
const roomOf = async (id: string) =>
  (
    await db.one<{ room_id: string | null }>(
      `SELECT room_id FROM public.products WHERE id = '${id}'`,
    )
  ).room_id;

/** Everything a refused call must leave untouched. */
async function state() {
  return {
    products: await productCount(),
    levels: await levelCount(),
    inShopBRoom: await levelsInRoom(R_B),
    pRoom: await roomOf(P),
    levelsRows: await db.query(
      "SELECT room_id, product_id, shop_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id, quantity",
    ),
  };
}

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  // manage_product reads profiles.is_admin, which the shared baseline lacks.
  await db.exec(
    `CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false);
     INSERT INTO auth.users VALUES ('${U_ADMIN}');
     INSERT INTO public.profiles VALUES ('${U_A}', false), ('${U_B}', false), ('${U_ADMIN}', true);`,
  );
});
afterAll(async () => db?.close());

// ─── INSERT ───────────────────────────────────────────────────────────────────

describe("INSERT with a room_id", () => {
  it("a room of ANOTHER shop is refused: no product, no inventory_levels row anywhere", async () => {
    const before = await state();
    const r = await call(
      U_A,
      "INSERT",
      product({ id: ID(3000), room_id: R_B, quantity: 7 }),
    );
    expect(r.error, JSON.stringify(r)).toBe(WRONG_ROOM);
    expect(await state()).toEqual(before);
    expect(await levelsInRoom(R_B)).toBe(before.inShopBRoom);
  });

  it("a room that does not exist gives exactly the same error", async () => {
    const foreign = await call(
      U_A,
      "INSERT",
      product({ id: ID(3001), room_id: R_B }),
    );
    const missing = await call(
      U_A,
      "INSERT",
      product({ id: ID(3001), room_id: ID(3999) }),
    );
    expect(missing.error).toBe(foreign.error);
  });

  it("a room of the shop works: the product exists and its level is in THAT room", async () => {
    const id = ID(3010);
    expect(
      await call(U_A, "INSERT", product({ id, room_id: R_BACK, quantity: 5 })),
    ).toEqual({ id });
    expect(await roomOf(id)).toBe(R_BACK);
    expect(
      await db.query(
        `SELECT shop_id, room_id, quantity FROM public.inventory_levels WHERE product_id = '${id}'`,
      ),
    ).toEqual([{ shop_id: SHOP_A, room_id: R_BACK, quantity: 5 }]);
  });

  it("no room_id at all still works (location is optional)", async () => {
    const id = ID(3011);
    expect(await call(U_A, "INSERT", product({ id, sku: "T-NR" }))).toEqual({
      id,
    });
    expect(await roomOf(id)).toBeNull();
    expect(
      await num(
        `SELECT count(*) AS n FROM public.inventory_levels WHERE product_id = '${id}'`,
      ),
    ).toBe(0);
  });

  it("replaying an applied INSERT is still an idempotent no-op", async () => {
    const id = ID(3012);
    const m = product({ id, room_id: R_FRONT, sku: "T-RP", quantity: 3 });
    expect(await call(U_A, "INSERT", m)).toEqual({ id });
    const before = await state();
    expect(await call(U_A, "INSERT", m)).toEqual({ id });
    expect(await state()).toEqual(before);
  });

  it("shop B's own member can use shop B's room", async () => {
    const id = ID(3013);
    expect(
      await call(
        U_B,
        "INSERT",
        product({ id, shop_id: SHOP_B, room_id: R_B, sku: "B-1" }),
      ),
    ).toEqual({ id });
    expect(await roomOf(id)).toBe(R_B);
  });
});

// ─── UPDATE ───────────────────────────────────────────────────────────────────

describe("UPDATE with a room_id", () => {
  it("a room of ANOTHER shop is refused: product room and all inventory_levels unchanged", async () => {
    const before = await state();
    const r = await call(
      U_A,
      "UPDATE",
      JSON.stringify({ id: P, shop_id: SHOP_A, room_id: R_B, name: "Hijack" }),
    );
    expect(r.error, JSON.stringify(r)).toBe(WRONG_ROOM);
    expect(await state()).toEqual(before);
    expect(
      (
        await db.one<{ name: string }>(
          `SELECT name FROM public.products WHERE id = '${P}'`,
        )
      ).name,
    ).toBe("Tyre"); // nothing else of the payload was applied either
  });

  it("a non-existent room gives exactly the same error as another shop's room", async () => {
    const foreign = await call(
      U_A,
      "UPDATE",
      JSON.stringify({ id: P, shop_id: SHOP_A, room_id: R_B }),
    );
    const missing = await call(
      U_A,
      "UPDATE",
      JSON.stringify({ id: P, shop_id: SHOP_A, room_id: ID(3998) }),
    );
    expect(missing.error).toBe(foreign.error);
  });

  it("a room of the shop works", async () => {
    expect(
      await call(
        U_A,
        "UPDATE",
        JSON.stringify({ id: P, shop_id: SHOP_A, room_id: R_BACK }),
      ),
    ).toEqual({ id: P });
    expect(await roomOf(P)).toBe(R_BACK);
  });

  it("an UPDATE without room_id changes the other fields and leaves the room alone", async () => {
    const room = await roomOf(P);
    expect(
      await call(
        U_A,
        "UPDATE",
        JSON.stringify({ id: P, shop_id: SHOP_A, price: 321 }),
      ),
    ).toEqual({ id: P });
    expect(await roomOf(P)).toBe(room);
    expect(
      Number(
        (
          await db.one<{ price: string }>(
            `SELECT price FROM public.products WHERE id = '${P}'`,
          )
        ).price,
      ),
    ).toBe(321);
  });

  it("another shop's product is still untouched (UPDATE stays scoped to the shop)", async () => {
    const before = await roomOf(P_B);
    expect(
      await call(
        U_A,
        "UPDATE",
        JSON.stringify({ id: P_B, shop_id: SHOP_A, room_id: R_FRONT }),
      ),
    ).toEqual({ id: P_B });
    expect(await roomOf(P_B)).toBe(before);
  });
});

// ─── authorization is unchanged ───────────────────────────────────────────────

describe("authorization is unchanged", () => {
  it("a non-member is still 'Not authorized' (and no room check answers first)", async () => {
    const r = await call(
      U_B,
      "INSERT",
      product({ id: ID(3020), room_id: R_FRONT }), // shop A, caller is B
    );
    expect(r.error, JSON.stringify(r)).toMatch(/Not authorized/);
  });

  it("a platform admin (no membership) cannot use a foreign room either", async () => {
    const before = await state();
    const r = await call(
      U_ADMIN,
      "INSERT",
      product({ id: ID(3021), room_id: R_B }),
    );
    expect(r.error, JSON.stringify(r)).toBe(WRONG_ROOM);
    expect(await state()).toEqual(before);
  });

  it("a platform admin can still manage a shop's product with that shop's room", async () => {
    const id = ID(3022);
    expect(
      await call(
        U_ADMIN,
        "INSERT",
        product({ id, room_id: R_FRONT, sku: "T-ADM" }),
      ),
    ).toEqual({ id });
    expect(await roomOf(id)).toBe(R_FRONT);
  });
});
