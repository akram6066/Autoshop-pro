/**
 * preview_stock_transfer: authorization before disclosure, scoped lookups.
 *
 * Before (20261107190000 as first written): the source product was looked up
 * by id alone, so a non-member got "Not authorized" for a product that exists
 * and "Source product not found" for one that does not (an id-existence
 * oracle); the inventory_levels reads had no shop filter; and the variant
 * lookup took any variant id, whatever product (or shop) it belonged to.
 *
 * Now: the caller is authorized against the source product's shop first (a
 * missing product and a foreign product give the same error, as in
 * transfer_stock), the level reads are scoped to the shop that owns the
 * product, and the variant must belong to the source product.
 *
 * Function body under test: 20261107190000, loaded by featureMigrations().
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
} from "./harness";

/** A member of BOTH shops (the only kind of user who can preview a cross-shop move). */
const U_D = ID(5);

/** Same sku in both shops: shop A's product and its counterpart in shop B. */
const P_SKU_A = ID(3500);
const P_SKU_B = ID(3501);
/** A second sku pair with NO variants on either side (plain level lookup). */
const P_PLAIN_A = ID(3504);
const P_PLAIN_B = ID(3505);
/** A size-"S" variant of shop B's product. */
const V_SB = ID(3502);
/** A product of shop A whose room-less stock has a polluted level row of shop B. */
const P_POL = ID(3503);

const NOT_FOUND = "Source product not found";

let db: TestDb;

interface Preview {
  available: number;
  dest_available: number;
  same_shop: boolean;
  same_location: boolean;
  dest_product_exists: boolean;
  dest_variant_exists: boolean;
  dest_structure_conflict: boolean;
  dest_room_sku_exists: boolean;
  dest_room_sku_product_name: string | null;
}

async function preview(
  user: string | null,
  a: {
    product?: string;
    variant?: string | null;
    from?: string | null;
    destShop?: string;
    destRoom?: string;
  } = {},
): Promise<{ r?: Preview; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ r: Preview }>(
      `SELECT public.preview_stock_transfer($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid) AS r`,
      [
        a.product ?? P,
        a.variant ?? null,
        a.from === undefined ? R_FRONT : a.from,
        a.destShop ?? SHOP_A,
        a.destRoom ?? R_BACK,
      ],
    );
    return { r: rows[0].r };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_D}');
     INSERT INTO public.shop_members VALUES
       ('${SHOP_A}', '${U_D}', 'owner'),
       ('${SHOP_B}', '${U_D}', 'owner');
     INSERT INTO public.products (id, shop_id, room_id, name, sku, quantity) VALUES
       ('${P_SKU_A}',   '${SHOP_A}', '${R_FRONT}', 'Shared SKU tyre', 'SKU-X', 3),
       ('${P_SKU_B}',   '${SHOP_B}', '${R_B}',     'Shared SKU tyre', 'SKU-X', 5),
       ('${P_PLAIN_A}', '${SHOP_A}', '${R_FRONT}', 'Plain tyre',      'SKU-Y', 3),
       ('${P_PLAIN_B}', '${SHOP_B}', '${R_B}',     'Plain tyre',      'SKU-Y', 5),
       ('${P_POL}',     '${SHOP_A}', NULL,         'Polluted tyre',   'SKU-P', 0);
     INSERT INTO public.product_variants (id, product_id, size, quantity)
       VALUES ('${V_SB}', '${P_SKU_B}', 'S', 2);
     -- A level of shop B for shop A's product in shop A's room: what the old
     -- manage_product could write. It must never be read as shop A's stock.
     INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity)
       VALUES ('${SHOP_B}', '${R_FRONT}', '${P_POL}', 77);`,
  );
});
afterAll(async () => db?.close());

describe("authorization comes before anything is revealed", () => {
  it("a non-member gets 'Source product not found' for a foreign product", async () => {
    const r = await preview(U_B, { destShop: SHOP_B, destRoom: R_B });
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
  });

  it("a product that does not exist gives exactly the same error as a foreign one", async () => {
    const foreign = await preview(U_B, { destShop: SHOP_B, destRoom: R_B });
    const missing = await preview(U_B, {
      product: ID(3999),
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(missing.error).toBe(foreign.error);
  });

  it("a member of the source shop who is not a member of the destination shop is refused", async () => {
    const r = await preview(U_A, { destShop: SHOP_B, destRoom: R_B });
    expect(r.error, JSON.stringify(r)).toBe("Not authorized");
  });

  it("anonymous execution is denied at the privilege check", async () => {
    const r = await preview(null);
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function preview_stock_transfer/i,
    );
  });
});

describe("legitimate previews are unchanged", () => {
  it("same-shop move: both room levels, same_shop true, same_location false", async () => {
    const { r, error } = await preview(U_A);
    expect(error).toBeUndefined();
    expect(r).toMatchObject({
      available: 6, // Front
      dest_available: 4, // Back
      same_shop: true,
      same_location: false,
      dest_product_exists: false,
    });
  });

  it("same room is reported as the same location", async () => {
    const { r } = await preview(U_A, { destRoom: R_FRONT });
    expect(r).toMatchObject({ same_shop: true, same_location: true });
  });

  it("cross-shop move by a member of both shops finds the counterpart product and its level", async () => {
    const { r, error } = await preview(U_D, {
      product: P_PLAIN_A,
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(error).toBeUndefined();
    expect(r).toMatchObject({
      available: 3,
      dest_available: 5,
      same_shop: false,
      dest_product_exists: true,
      dest_variant_exists: false,
    });
  });
});

describe("lookups are scoped", () => {
  it("a variant id that is not a variant of the source product is ignored", async () => {
    // V_SB belongs to shop B's product with the same sku. Before, its size
    // was looked up and matched in the destination, so the preview claimed
    // dest_variant_exists for a variant the source product does not have.
    const { r, error } = await preview(U_D, {
      product: P_SKU_A,
      variant: V_SB,
      destShop: SHOP_B,
      destRoom: R_B,
    });
    expect(error).toBeUndefined();
    expect(r!.dest_variant_exists).toBe(false);
    expect(r!.available).toBe(0);
  });

  it("another shop's inventory_levels row is never read as the source shop's stock", async () => {
    // Without the shop filter this reported available: 77.
    const { r } = await preview(U_A, { product: P_POL, from: R_FRONT });
    expect(r!.available).toBe(0);
  });
});
