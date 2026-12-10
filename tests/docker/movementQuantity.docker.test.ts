/**
 * PostgreSQL 17 (real Supabase image): movement quantities are positive whole numbers
 * (migration 20261204110000_reject_negative_movement_quantities.sql).
 *
 * The finding was measured on this very image in Phase 6: a RESTOCK of -50 added 50. The
 * migration chain here is complete, so the fix is in place; the "finding" is reproduced by
 * re-installing the previous function body (20261130180000) in a scratch database, then the
 * new one. Every call is its own PostgreSQL session.
 *
 * Run with: npm run test:docker
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  createDatabase,
  id,
  jsonb,
  scalar,
  sql,
  sqlAsync,
  user,
} from "./pgDocker";

const MIG = resolve(__dirname, "../../supabase/migrations");
const OLD = readFileSync(
  resolve(MIG, "20261130180000_require_size_for_sized_product_movements.sql"),
  "utf8",
);
const NEW = readFileSync(
  resolve(MIG, "20261204110000_reject_negative_movement_quantities.sql"),
  "utf8",
);
const NEW_MSG =
  "Invalid movement: quantity must be a whole number greater than 0";

const O = id(9901),
  A = id(9910),
  RA = id(9920),
  P = id(9930);
let db: string;
let seq = 100;
const nid = () => id(++seq);

const mv = (o: Record<string, unknown>, fn = "record_inventory_movement") => {
  const mid = (o.id as string) ?? nid();
  return sql(
    db,
    user(O),
    `SELECT public.${fn}(${jsonb({
      id: mid,
      shop_id: A,
      product_id: P,
      location_id: RA,
      movement_type: "RESTOCK",
      quantity: 1,
      idempotency_key: `adj_${mid}`,
      ...o,
    })})`,
  );
};
const total = () =>
  Number(
    scalar(db, admin, `SELECT quantity FROM public.products WHERE id='${P}'`),
  );
const ledger = () =>
  Number(scalar(db, admin, "SELECT count(*) FROM public.inventory_movements"));

beforeAll(() => {
  db = createDatabase("movqty_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU','T',20,5000);
    INSERT INTO public.inventory_levels(shop_id,room_id,product_id,quantity) VALUES ('${A}','${RA}','${P}',20)
      ON CONFLICT DO NOTHING;`,
  );
});

describe("the finding, then the fix", () => {
  const OLD_ID = id(9001);
  it("with the previous body a RESTOCK of -5 is accepted and ADDS 5", () => {
    expect(sql(db, admin, OLD).ok).toBe(true);
    const t0 = total();
    const r = mv({ id: OLD_ID, quantity: -5, idempotency_key: "adj_old_neg" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(total()).toBe(t0 + 5);
  });

  it("after the migration new negative / fractional / non-numeric quantities are refused (22023) and move nothing", () => {
    expect(sql(db, admin, NEW).ok).toBe(true);
    const t0 = total(),
      l0 = ledger();
    for (const [t, q] of [
      ["RESTOCK", -50],
      ["ADJUSTMENT_OUT", -2],
      ["DAMAGE", -1],
      ["RECEIVE", 2.5],
      ["LOSS", "abc"],
      ["RESTOCK", "99999999999999999999999"],
    ] as const) {
      const r = mv({ movement_type: t, quantity: q });
      expect(r.error?.message, `${t} ${q}`).toBe(NEW_MSG);
      expect(r.error?.code).toBe("22023");
    }
    expect(total()).toBe(t0);
    expect(ledger()).toBe(l0);
  });

  it("zero and NULL keep the existing message", () => {
    expect(mv({ quantity: 0 }).error?.message).toBe(
      "Movement quantity must be greater than zero",
    );
    expect(mv({ quantity: null }).error?.message).toBe(
      "Movement quantity must be greater than zero",
    );
  });

  it("positive semantics are unchanged: inbound adds, outbound removes, the ledger is signed", () => {
    for (const [t, sign] of [
      ["RESTOCK", 1],
      ["RECEIVE", 1],
      ["ADJUSTMENT_IN", 1],
      ["ADJUSTMENT_OUT", -1],
      ["DAMAGE", -1],
      ["LOSS", -1],
    ] as const) {
      const t0 = total();
      const mid = nid();
      expect(mv({ id: mid, movement_type: t, quantity: 2 }).ok, t).toBe(true);
      expect(total(), t).toBe(t0 + sign * 2);
      expect(
        Number(
          scalar(
            db,
            admin,
            `SELECT quantity FROM public.inventory_movements WHERE id='${mid}'`,
          ),
        ),
        t,
      ).toBe(sign * 2);
    }
  });

  it("the movement recorded under the old behaviour still replays as a success and moves nothing", () => {
    const t0 = total(),
      l0 = ledger();
    const r = mv({ id: OLD_ID, quantity: -5, idempotency_key: "adj_old_neg" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(total()).toBe(t0);
    expect(ledger()).toBe(l0);
  });

  it("another user replaying it is still the sync conflict", () => {
    const other = id(9902);
    sql(
      db,
      admin,
      `INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${other}','o2@t.test','{}');
                    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${other}','owner')`,
    );
    const r = sql(
      db,
      user(other),
      `SELECT public.record_inventory_movement(${jsonb({
        id: OLD_ID,
        shop_id: A,
        product_id: P,
        location_id: RA,
        movement_type: "RESTOCK",
        quantity: -5,
        idempotency_key: "adj_old_neg",
      })})`,
    );
    expect(r.error?.code).toBe("23505");
    expect(r.error?.detail).toBe("sync_conflict");
  });

  it("the legacy record_stock_movement wrapper inherits the rule", () => {
    const t0 = total();
    const bad = mv(
      {
        type: "IN",
        delta: -3,
        reason: "restock",
        movement_type: undefined,
        quantity: undefined,
      },
      "record_stock_movement",
    );
    expect(bad.error?.message).toBe(NEW_MSG);
    expect(total()).toBe(t0);
    const good = mv(
      {
        type: "IN",
        delta: 3,
        reason: "restock",
        movement_type: undefined,
        quantity: undefined,
      },
      "record_stock_movement",
    );
    expect(good.ok, JSON.stringify(good)).toBe(true);
    expect(total()).toBe(t0 + 3);
  });

  it("two concurrent identical negative requests are both refused (no stock moves)", async () => {
    const t0 = total();
    const mid = nid();
    const q = `SELECT public.record_inventory_movement(${jsonb({ id: mid, shop_id: A, product_id: P, location_id: RA, movement_type: "RESTOCK", quantity: -9, idempotency_key: `adj_${mid}` })})`;
    const [a, b] = await Promise.all([
      sqlAsync(db, user(O), q),
      sqlAsync(db, user(O), q),
    ]);
    expect(a.error?.message).toBe(NEW_MSG);
    expect(b.error?.message).toBe(NEW_MSG);
    expect(total()).toBe(t0);
  });
});
