/**
 * Security surface of 20261205100000_idempotency_payload_fingerprints.sql on PostgreSQL 17 with the
 * real Supabase roles (anon, authenticated, service_role) and default privileges.
 *
 *   - the nine internal helpers are executable by their owner only: not PUBLIC, not anon, not
 *     authenticated, not service_role; and an actual call by each of them is "permission denied";
 *   - the four RPCs keep exactly the access they had: authenticated and service_role may execute,
 *     anon and PUBLIC may not; SECURITY DEFINER with a pinned search_path, owned by postgres;
 *   - a client role cannot INSERT or UPDATE payload_hash directly (so nobody can null their own row
 *     to turn it into a "legacy" row that replays with any payload).
 *
 * The BEFORE / AFTER comparison of every function, ACL, policy and trigger is in
 * tests/db/idempotencyFingerprintsGrants.db.test.ts (the real chain, PGlite).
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
  service,
  sql,
  user,
} from "./pgDocker";

const O = id(9991),
  A = id(9992),
  RA = id(9993),
  P = id(9994);
let db: string;

const RPCS = [
  "record_sale(jsonb,jsonb)",
  "record_customer_payment(jsonb)",
  "process_customer_return(jsonb)",
  "record_inventory_movement(jsonb)",
];
const HELPERS = [
  "_idem_num(text)",
  "_idem_int(text)",
  "_idem_int8(text)",
  "_idem_uuid(text,text)",
  "_idem_hash(jsonb)",
  "_sale_payload_hash(jsonb,jsonb)",
  "_movement_payload_hash(jsonb)",
  "_payment_payload_hash(jsonb)",
  "_return_payload_hash(jsonb)",
];
const priv = (role: string, fn: string) =>
  scalar(
    db,
    admin,
    `SELECT has_function_privilege('${role}', 'public.${fn}'::regprocedure, 'EXECUTE')`,
  ) === "t";
const info = (fn: string) =>
  JSON.parse(
    scalar(
      db,
      admin,
      `SELECT jsonb_build_object('definer', prosecdef, 'config', proconfig, 'owner', proowner::regrole::text, 'acl', proacl::text)::text FROM pg_proc WHERE oid = 'public.${fn}'::regprocedure`,
    ),
  ) as {
    definer: boolean;
    config: string[] | null;
    owner: string;
    acl: string | null;
  };

beforeAll(() => {
  db = createDatabase("idemfp_sec");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU','T',100,100);
    INSERT INTO public.inventory_levels(shop_id,room_id,product_id,quantity) VALUES ('${A}','${RA}','${P}',100) ON CONFLICT DO NOTHING;`,
  );
});

describe.each(HELPERS)("helper %s", (fn) => {
  it("is executable by its owner only and pins search_path", () => {
    for (const role of ["anon", "authenticated", "service_role", "public"])
      expect(priv(role, fn), role).toBe(false);
    const i = info(fn);
    expect(i.owner).toBe("postgres");
    expect(i.definer).toBe(false);
    expect((i.config ?? []).join(",")).toMatch(/search_path=/);
    expect(i.acl).toBe("{postgres=X/postgres}");
  });

  it("an actual call by anon, authenticated and service_role is refused", () => {
    const call =
      fn.startsWith("_idem_num") || fn.startsWith("_idem_int")
        ? `public.${fn.split("(")[0]}('1')`
        : fn.startsWith("_idem_uuid")
          ? `public._idem_uuid('x', 'raw')`
          : fn.startsWith("_idem_hash")
            ? `public._idem_hash('{}'::jsonb)`
            : fn.startsWith("_sale")
              ? `public._sale_payload_hash('{}'::jsonb, '[]'::jsonb)`
              : `public.${fn.split("(")[0]}('{}'::jsonb)`;
    for (const actor of [anon, user(O), service]) {
      const r = sql(db, actor, `SELECT ${call}`);
      expect(r.ok, JSON.stringify(r)).toBe(false);
      expect(r.error?.code).toBe("42501");
      expect(r.error?.message).toMatch(/permission denied/i);
    }
    // the owner (and so the SECURITY DEFINER RPCs that run as it) can
    expect(sql(db, admin, `SELECT ${call}`).ok).toBe(true);
  });
});

describe.each(RPCS)("RPC %s", (fn) => {
  it("is SECURITY DEFINER, owned by postgres, search_path pinned; authenticated and service_role may execute, anon and PUBLIC may not", () => {
    const i = info(fn);
    expect(i.definer).toBe(true);
    expect(i.owner).toBe("postgres");
    expect((i.config ?? []).join(",")).toMatch(/^search_path=public/);
    expect(priv("authenticated", fn)).toBe(true);
    expect(priv("service_role", fn)).toBe(true);
    expect(priv("anon", fn)).toBe(false);
    expect(priv("public", fn)).toBe(false);
    expect(i.acl).toBe(
      "{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}",
    );
  });
});

describe("the RPCs still behave at the permission boundary", () => {
  it("anon cannot call any of the four; authenticated can (and reaches the function body)", () => {
    const calls = [
      `SELECT public.record_sale('{}'::jsonb, '[]'::jsonb)`,
      `SELECT public.record_customer_payment('{}'::jsonb)`,
      `SELECT public.process_customer_return('{}'::jsonb)`,
      `SELECT public.record_inventory_movement('{}'::jsonb)`,
    ];
    for (const c of calls) {
      const a = sql(db, anon, c);
      expect(a.error?.code, c).toBe("42501");
      expect(a.error?.message, c).toMatch(/permission denied for function/i);
      const u = sql(db, user(O), c);
      // an empty payload is refused by the BODY (not by a permission check)
      expect(u.ok, c).toBe(false);
      expect(u.error?.message, c).not.toMatch(
        /permission denied for function/i,
      );
    }
  });
});

describe("payload_hash cannot be written by a client", () => {
  it.each([
    "sales",
    "customer_payments",
    "customer_returns",
    "inventory_movements",
  ])(
    "%s: no INSERT / UPDATE of payload_hash for anon or authenticated",
    (t) => {
      for (const role of ["anon", "authenticated"]) {
        expect(
          scalar(
            db,
            admin,
            `SELECT has_column_privilege('${role}', 'public.${t}', 'payload_hash', 'UPDATE')`,
          ),
          `${role} UPDATE`,
        ).toBe("f");
        expect(
          scalar(
            db,
            admin,
            `SELECT has_column_privilege('${role}', 'public.${t}', 'payload_hash', 'INSERT')`,
          ),
          `${role} INSERT`,
        ).toBe("f");
      }
    },
  );

  it("a real attempt by the sale's own creator to null the fingerprint is refused, and the row keeps it", () => {
    const sid = id(9995);
    expect(
      sql(
        db,
        user(O),
        `SELECT public.record_sale(${jsonb({ id: sid, shop_id: A, total_amount: 100, amount_paid: 100, payment_method: "cash" })}, ${jsonb([{ id: id(9996), product_id: P, room_id: RA, quantity: 1, unit_price: 100 }])})`,
      ).ok,
    ).toBe(true);
    const r = sql(
      db,
      user(O),
      `UPDATE public.sales SET payload_hash = NULL WHERE id = '${sid}'`,
    );
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("42501");
    expect(
      scalar(
        db,
        admin,
        `SELECT payload_hash FROM public.sales WHERE id = '${sid}'`,
      ),
    ).toMatch(/^v1:[0-9a-f]{64}$/);
  });
});
