/**
 * PostgreSQL 17 (real Supabase image): cross-shop transfers the DESTINATION shop approves
 * (20261213100000).
 *
 * Proves: a request moves NO stock; staff can file one only toward a shop that shares an owner
 * with the source (the November "staff creates their own shop" hole stays closed); only the
 * destination's owner / 'approve_transfers' holders decide; nobody but an owner approves their
 * own request; approval moves the stock exactly once with paired ledger rows and re-checks the
 * stock; reject / cancel move nothing; the trail is visible to owners and hidden from outsiders;
 * clients cannot write the table.
 *
 * Run with: npm run test:docker
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  anon,
  createDatabase,
  id,
  jsonb,
  scalar,
  sql,
  user,
} from "./pgDocker";

const O = id(9901), // owner of A and B
  S = id(9902), // staff of A (may transfer)
  S2 = id(9903), // staff of A (no transfer permission)
  T = id(9904), // staff of A, and owner of his own shop X (the thief)
  AP = id(9905), // staff of B with approve_transfers
  BS = id(9906), // staff of B without it
  M = id(9907); // staff of A AND B, with approve_transfers in B
const A = id(9910),
  B = id(9911),
  X = id(9912);
const RA = id(9920),
  RB = id(9921),
  RB2 = id(9922),
  RX = id(9923);
const P = id(9930);

let db: string;
let seq = 5000;
const nid = () => id(++seq);

const request = (who: string, qty: number, dest = B, rid = nid()) => ({
  rid,
  res: sql(
    db,
    user(who),
    `SELECT public.request_shop_transfer('${rid}','${P}',NULL,'${RA}','${dest}',${qty},'restock')`,
  ),
});
const approve = (who: string, rid: string, room = RB) =>
  sql(db, user(who), `SELECT public.approve_shop_transfer('${rid}','${room}')`);
const level = (shop: string, room: string, product = P) =>
  Number(
    scalar(
      db,
      admin,
      `SELECT COALESCE((SELECT quantity FROM public.inventory_levels WHERE shop_id='${shop}' AND room_id='${room}' AND product_id='${product}' AND variant_id IS NULL),0)`,
    ),
  );
const status = (rid: string) =>
  scalar(
    db,
    admin,
    `SELECT status FROM public.shop_transfer_requests WHERE id='${rid}'`,
  );
const setLevel = (n: number) =>
  sql(
    db,
    admin,
    `UPDATE public.inventory_levels SET quantity=${n} WHERE shop_id='${A}' AND room_id='${RA}' AND product_id='${P}'`,
  );

beforeAll(() => {
  db = createDatabase("shop_transfer_requests_t");
  const r = sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES
      ('${O}','o@t.test','{}'),('${S}','s@t.test','{}'),('${S2}','s2@t.test','{}'),
      ('${T}','t@t.test','{}'),('${AP}','ap@t.test','{}'),('${BS}','bs@t.test','{}'),('${M}','m@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','Shop A'),('${B}','Shop B'),('${X}','Shop X');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES
      ('${A}','${O}','owner'),('${B}','${O}','owner'),
      ('${A}','${S}','staff'),('${A}','${S2}','staff'),('${A}','${T}','staff'),('${A}','${M}','staff'),
      ('${X}','${T}','owner'),
      ('${B}','${AP}','staff'),('${B}','${BS}','staff'),('${B}','${M}','staff');
    UPDATE public.shop_members SET permissions='{"adjust_stock":false}'::jsonb WHERE user_id='${S2}';
    UPDATE public.shop_members SET permissions='{"approve_transfers":true}'::jsonb WHERE user_id IN ('${AP}','${M}') AND shop_id='${B}';
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RB}','${B}','RB'),('${RB2}','${B}','RB2'),('${RX}','${X}','RX');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU-A','Tyres',10,5000);`,
  );
  expect(r.error).toBeNull();
});

describe("setup sanity", () => {
  it("the source product has a stock level to move", () => {
    expect(level(A, RA)).toBe(10);
  });
  it("approve_transfers is a known permission key, default off", () => {
    expect(
      scalar(
        db,
        user(O),
        `SELECT public.set_member_permissions('${A}','${S}','{"approve_transfers":true}'::jsonb)::text`,
      ),
    ).toBeDefined();
    sql(
      db,
      admin,
      `UPDATE public.shop_members SET permissions='{}'::jsonb WHERE user_id='${S}'`,
    );
    expect(
      scalar(
        db,
        user(S),
        `SELECT public.has_shop_permission('${A}','approve_transfers')::text`,
      ),
    ).toBe("false");
  });
});

describe("requesting", () => {
  it("staff with transfer permission can request toward a same-owner shop, and NO stock moves", () => {
    const { rid, res } = request(S, 3);
    expect(res.error).toBeNull();
    expect(status(rid)).toBe("pending");
    expect(level(A, RA)).toBe(10);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.shop_notifications WHERE shop_id='${B}' AND title='Transfer awaiting approval'`,
        ),
      ),
    ).toBeGreaterThanOrEqual(1);
  });

  it("the November hole stays closed: a staff member cannot send to a shop only they own", () => {
    const before = scalar(
      db,
      admin,
      `SELECT count(*) FROM public.shop_transfer_requests`,
    );
    const { res } = request(T, 3, X);
    expect(res.error?.message).toMatch(/Not authorized for destination shop/);
    expect(
      scalar(db, admin, `SELECT count(*) FROM public.shop_transfer_requests`),
    ).toBe(before);
  });

  it("refuses staff without the transfer permission, strangers, anon, the same shop, and too much stock", () => {
    expect(request(S2, 1).res.error?.message).toMatch(/permission/);
    expect(request(AP, 1).res.error?.message).toMatch(
      /Source product not found/,
    );
    expect(
      sql(
        db,
        anon,
        `SELECT public.request_shop_transfer('${nid()}','${P}',NULL,'${RA}','${B}',1,'x')`,
      ).error,
    ).not.toBeNull();
    expect(request(S, 1, A).res.error?.message).toMatch(
      /Not authorized for destination shop/,
    );
    expect(request(S, 999).res.error?.message).toMatch(/Insufficient stock/);
    expect(request(S, 0).res.error?.message).toMatch(/greater than 0/);
  });

  it("is idempotent for the same creator and a conflict for anyone else", () => {
    const { rid } = request(S, 1);
    const again = sql(
      db,
      user(S),
      `SELECT public.request_shop_transfer('${rid}','${P}',NULL,'${RA}','${B}',1,'restock')`,
    );
    expect(again.error).toBeNull();
    const other = sql(
      db,
      user(M),
      `SELECT public.request_shop_transfer('${rid}','${P}',NULL,'${RA}','${B}',1,'restock')`,
    );
    expect(other.error?.message).toMatch(/Sync conflict/);
    sql(db, user(S), `SELECT public.cancel_shop_transfer('${rid}')`);
  });

  it("lists only same-owner destinations, and nothing for a caller without the permission", () => {
    const names = (who: string) =>
      scalar(
        db,
        user(who),
        `SELECT COALESCE(string_agg(name, ','),'') FROM public.list_transfer_destinations('${A}')`,
      );
    expect(names(S)).toBe("Shop B");
    expect(names(T)).toBe("Shop B"); // T may transfer in A, but X is never listed
    expect(names(S2)).toBe("");
    expect(names(BS)).toBe("");
  });
});

describe("deciding", () => {
  it("only the destination's owner or an approver can approve; the source side and outsiders cannot", () => {
    const { rid } = request(S, 2);
    for (const who of [S, S2, T, BS]) {
      expect(approve(who, rid).error?.message).toMatch(
        /Transfer request not found/,
      );
    }
    expect(
      sql(db, anon, `SELECT public.approve_shop_transfer('${rid}','${RB}')`)
        .error,
    ).not.toBeNull();
    expect(status(rid)).toBe("pending");
    expect(level(A, RA)).toBe(10);
    sql(db, user(S), `SELECT public.cancel_shop_transfer('${rid}')`);
  });

  it("approval moves the stock once, with paired ledger rows, and records who decided", () => {
    const { rid } = request(S, 4);
    const ok = approve(AP, rid);
    expect(ok.error).toBeNull();
    expect(status(rid)).toBe("approved");
    expect(level(A, RA)).toBe(6);
    const destProduct = scalar(
      db,
      admin,
      `SELECT id FROM public.products WHERE shop_id='${B}' AND sku='SKU-A'`,
    );
    expect(level(B, RB, destProduct)).toBe(4);
    expect(
      scalar(
        db,
        admin,
        `SELECT decided_by::text FROM public.shop_transfer_requests WHERE id='${rid}'`,
      ),
    ).toBe(AP);
    expect(
      scalar(
        db,
        admin,
        `SELECT string_agg(movement_type || ':' || quantity::text, ',' ORDER BY movement_type) FROM public.inventory_movements WHERE reference_id='${rid}'`,
      ),
    ).toBe("TRANSFER_IN:4,TRANSFER_OUT:-4");
    expect(
      scalar(
        db,
        admin,
        `SELECT performed_by::text FROM public.inventory_movements WHERE reference_id='${rid}' AND movement_type='TRANSFER_OUT'`,
      ),
    ).toBe(S);

    // replaying the approval is harmless; a second approver is refused; nothing moves again
    expect(approve(AP, rid).error).toBeNull();
    expect(approve(O, rid).error?.message).toMatch(/already approved/);
    expect(level(A, RA)).toBe(6);
    expect(level(B, RB, destProduct)).toBe(4);
  });

  it("nobody but an owner approves their own request", () => {
    // M is staff in A (may transfer) AND an approver in B
    const mine = request(M, 1);
    expect(mine.res.error).toBeNull();
    expect(approve(M, mine.rid).error?.message).toMatch(
      /cannot approve a transfer you requested yourself/,
    );
    expect(status(mine.rid)).toBe("pending");
    sql(db, user(M), `SELECT public.cancel_shop_transfer('${mine.rid}')`);

    // O owns both: may request and approve
    const own = request(O, 1);
    expect(own.res.error).toBeNull();
    expect(approve(O, own.rid, RB2).error).toBeNull();
    expect(status(own.rid)).toBe("approved");
    expect(level(A, RA)).toBe(5);
  });

  it("re-checks the stock at approval time and leaves the request pending when it is gone", () => {
    const { rid } = request(S, 5);
    setLevel(2); // sold in the meantime
    const res = approve(AP, rid);
    expect(res.error?.message).toMatch(/Insufficient stock/);
    expect(status(rid)).toBe("pending");
    expect(level(A, RA)).toBe(2);
    setLevel(5);
    sql(db, user(S), `SELECT public.cancel_shop_transfer('${rid}')`);
  });

  it("rejecting keeps the reason, moves nothing and ends the request", () => {
    const { rid } = request(S, 2);
    expect(
      sql(db, user(BS), `SELECT public.reject_shop_transfer('${rid}','no')`)
        .error?.message,
    ).toMatch(/not found/);
    const res = sql(
      db,
      user(AP),
      `SELECT public.reject_shop_transfer('${rid}','Not needed this month')`,
    );
    expect(res.error).toBeNull();
    expect(status(rid)).toBe("rejected");
    expect(
      scalar(
        db,
        admin,
        `SELECT decision_note FROM public.shop_transfer_requests WHERE id='${rid}'`,
      ),
    ).toBe("Not needed this month");
    expect(level(A, RA)).toBe(5);
    expect(approve(AP, rid).error?.message).toMatch(/already rejected/);
    expect(
      sql(db, user(S), `SELECT public.cancel_shop_transfer('${rid}')`).error
        ?.message,
    ).toMatch(/already rejected/);
  });

  it("cancelling: the requester or the source owner may; another staff member may not; it cannot be approved afterwards", () => {
    const a = request(S, 1);
    expect(
      sql(db, user(S2), `SELECT public.cancel_shop_transfer('${a.rid}')`).error
        ?.message,
    ).toMatch(/not found/);
    expect(
      sql(db, user(S), `SELECT public.cancel_shop_transfer('${a.rid}')`).error,
    ).toBeNull();
    expect(status(a.rid)).toBe("cancelled");
    expect(approve(AP, a.rid).error?.message).toMatch(/already cancelled/);

    const b = request(S, 1);
    expect(
      sql(db, user(O), `SELECT public.cancel_shop_transfer('${b.rid}')`).error,
    ).toBeNull();
    expect(status(b.rid)).toBe("cancelled");
  });
});

describe("the trail", () => {
  it("is visible to the requester, to owners and to destination approvers, and to no one else", () => {
    const { rid } = request(S, 1);
    const sees = (who: string) =>
      scalar(
        db,
        user(who),
        `SELECT count(*) FROM public.shop_transfer_requests WHERE id='${rid}'`,
      );
    expect(sees(S)).toBe("1");
    expect(sees(O)).toBe("1");
    expect(sees(AP)).toBe("1");
    expect(sees(S2)).toBe("0");
    expect(sees(BS)).toBe("0");
    expect(sees(T)).toBe("0");
    expect(
      sql(db, anon, `SELECT count(*) FROM public.shop_transfer_requests`).error,
    ).not.toBeNull();
    sql(db, user(S), `SELECT public.cancel_shop_transfer('${rid}')`);
  });

  it("clients cannot write the table directly", () => {
    const { rid } = request(S, 1);
    for (const stmt of [
      `UPDATE public.shop_transfer_requests SET status='approved' WHERE id='${rid}'`,
      `DELETE FROM public.shop_transfer_requests WHERE id='${rid}'`,
      `INSERT INTO public.shop_transfer_requests(id,from_shop_id,to_shop_id,quantity,reason,requested_by,product_name,from_shop_name,to_shop_name,from_room_name) VALUES ('${nid()}','${A}','${B}',1,'x','${S}','p','a','b','r')`,
    ]) {
      for (const who of [S, AP, O]) {
        expect(sql(db, user(who), stmt).error).not.toBeNull();
      }
    }
    expect(status(rid)).toBe("pending");
    sql(db, user(S), `SELECT public.cancel_shop_transfer('${rid}')`);
  });
});

describe("the existing owner-of-both instant path is untouched", () => {
  it("transfer_stock still works for the owner of both shops and still refuses staff", () => {
    const before = level(A, RA);
    const tid = nid();
    const ok = sql(
      db,
      user(O),
      `SELECT public.transfer_stock('${tid}','${P}',NULL,'${RA}','${B}','${RB}',1,'direct',NULL)`,
    );
    expect(ok.error).toBeNull();
    expect(level(A, RA)).toBe(before - 1);
    const refused = sql(
      db,
      user(S),
      `SELECT public.transfer_stock('${nid()}','${P}',NULL,'${RA}','${B}','${RB}',1,'direct',NULL)`,
    );
    expect(refused.error?.message).toMatch(
      /Not authorized for destination shop/,
    );
  });
});

void jsonb;
