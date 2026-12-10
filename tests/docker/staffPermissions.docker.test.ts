/**
 * PostgreSQL 17 (real Supabase image): per-staff permissions (20261210100000).
 *
 * Proves on the real engine, roles and default privileges: only an owner can set them; each gate
 * follows the grant in both directions (void sale, suppliers + their row-level security, stock
 * adjustment); the new functions are not callable by anon; clients still cannot write
 * shop_members directly.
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

const O = id(9801),
  S = id(9802),
  S2 = id(9803);
const A = id(9810),
  RA = id(9820),
  P = id(9830);

let db: string;
let seq = 700;
const nid = () => id(++seq);
const owner = () => user(O);
const set = (perms: Record<string, boolean>, who = S) =>
  sql(
    db,
    owner(),
    `SELECT public.set_member_permissions('${A}','${who}', ${jsonb(perms)})`,
  );
const sale = () => {
  const sid = nid();
  sql(
    db,
    admin,
    `INSERT INTO public.sales(id,shop_id,user_id,total_amount,amount_paid,payment_method,status) VALUES ('${sid}','${A}','${O}',100,100,'cash','completed')`,
  );
  return sid;
};
const reset = () =>
  sql(
    db,
    admin,
    `UPDATE public.shop_members SET permissions='{}'::jsonb WHERE shop_id='${A}'`,
  );
const move = (type: string) =>
  sql(
    db,
    user(S),
    `SELECT public.record_inventory_movement(${jsonb({ shop_id: A, product_id: P, room_id: RA, movement_type: type, quantity: 1 })})`,
  );

beforeAll(() => {
  db = createDatabase("staff_permissions_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${S}','s@t.test','{}'),('${S2}','s2@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${S}','staff'),('${A}','${S2}','staff');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU-A','Tyres',10,5000);`,
  );
});

describe("who can set permissions", () => {
  it("the owner can; staff (even for themselves), a stranger and anon cannot", () => {
    expect(set({ void_sales: true }).error).toBeNull();
    reset();
    for (const who of [S, S2]) {
      expect(
        sql(
          db,
          user(S),
          `SELECT public.set_member_permissions('${A}','${who}', ${jsonb({ void_sales: true })})`,
        ).error?.message,
      ).toMatch(/Only shop owners/);
    }
    expect(
      sql(
        db,
        anon,
        `SELECT public.set_member_permissions('${A}','${S}', '{}'::jsonb)`,
      ).error,
    ).not.toBeNull();
    expect(
      scalar(
        db,
        user(S),
        `SELECT public.has_shop_permission('${A}','void_sales')::text`,
      ),
    ).toBe("false");
  });
  it("rejects unknown keys and non-boolean values", () => {
    expect(set({ make_coffee: true }).error?.message).toMatch(
      /Unknown permission/,
    );
    expect(
      sql(
        db,
        owner(),
        `SELECT public.set_member_permissions('${A}','${S}', '{"void_sales":"yes"}'::jsonb)`,
      ).error?.message,
    ).toMatch(/true or false/);
  });
  it("clients cannot write shop_members directly", () => {
    expect(
      sql(
        db,
        user(S),
        `UPDATE public.shop_members SET permissions='{"void_sales":true}' WHERE user_id='${S}'`,
      ).error,
    ).not.toBeNull();
    expect(
      scalar(
        db,
        user(S),
        `SELECT public.has_shop_permission('${A}','void_sales')::text`,
      ),
    ).toBe("false");
  });
});

describe("the gates follow the grant", () => {
  it("void sales: refused, granted, revoked", () => {
    reset();
    const s1 = sale();
    expect(
      sql(db, user(S), `SELECT public.void_sale('${s1}','${A}')`).error,
    ).not.toBeNull();
    set({ void_sales: true });
    expect(
      sql(db, user(S), `SELECT public.void_sale('${s1}','${A}')`).error,
    ).toBeNull();
    expect(
      scalar(db, admin, `SELECT status FROM public.sales WHERE id='${s1}'`),
    ).toBe("voided");
    set({ void_sales: false });
    const s2 = sale();
    expect(
      sql(db, user(S), `SELECT public.void_sale('${s2}','${A}')`).error,
    ).not.toBeNull();
    expect(
      sql(db, user(S2), `SELECT public.void_sale('${s2}','${A}')`).error,
    ).not.toBeNull();
  });

  it("suppliers: closed by default (RPC and table), open with manage_purchases", () => {
    reset();
    const save = (u: string) =>
      sql(
        db,
        user(u),
        `SELECT public.save_supplier(${jsonb({ shop_id: A, name: `S-${nid()}` })})`,
      );
    expect(save(S).error?.message).toMatch(/Only owners/);
    expect(save(O).error).toBeNull();
    expect(
      scalar(
        db,
        user(S),
        `SELECT count(*)::text FROM public.suppliers WHERE shop_id='${A}'`,
      ),
    ).toBe("0");
    set({ manage_purchases: true });
    expect(save(S).error).toBeNull();
    expect(
      Number(
        scalar(
          db,
          user(S),
          `SELECT count(*)::text FROM public.suppliers WHERE shop_id='${A}'`,
        ),
      ),
    ).toBeGreaterThan(0);
    expect(
      scalar(
        db,
        user(S2),
        `SELECT count(*)::text FROM public.suppliers WHERE shop_id='${A}'`,
      ),
    ).toBe("0");
  });

  it("stock adjustment: on by default, withdrawn on request, receiving stays open", () => {
    reset();
    expect(move("ADJUSTMENT_IN").error).toBeNull();
    set({ adjust_stock: false });
    for (const t of ["ADJUSTMENT_IN", "DAMAGE", "LOSS"]) {
      expect(move(t).error?.message).toMatch(/permission to adjust stock/);
    }
    expect(move("RECEIVE").error).toBeNull();
  });
});

describe("surface", () => {
  it("anon cannot execute the new functions", () => {
    const n = scalar(
      db,
      admin,
      `SELECT count(*)::text FROM pg_proc p WHERE pronamespace='public'::regnamespace
      AND proname = ANY(ARRAY['has_shop_permission','member_can','get_my_permissions','get_member_permissions','set_member_permissions','staff_permission_keys','staff_permission_default'])
      AND has_function_privilege('anon', p.oid, 'EXECUTE')`,
    );
    expect(n).toBe("0");
  });
  it("the definer functions pin their search_path", () => {
    const n = scalar(
      db,
      admin,
      `SELECT count(*)::text FROM pg_proc p WHERE pronamespace='public'::regnamespace
      AND proname = ANY(ARRAY['has_shop_permission','get_my_permissions','get_member_permissions','set_member_permissions'])
      AND p.prosecdef AND p.proconfig IS NULL`,
    );
    expect(n).toBe("0");
  });
});
