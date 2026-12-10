/**
 * transfer_stock / execute_inventory_transfer: NO transfers between shops.
 *
 * Finding (security audit): a staff member of shop A created another shop (so
 * they became its owner) and moved stock from A into it. transfer_stock only
 * required the caller to be a MEMBER of both shops, and any membership is
 * enough, so the second shop the attacker made themselves satisfied the check.
 *
 * Fixed by 20261130120000_block_cross_shop_stock_transfers.sql: the destination
 * shop must be the source product's own shop. This is enforced in the database
 * function, so it holds for a hand-written RPC call, a forged destination id,
 * the legacy execute_inventory_transfer wrapper and a replayed offline-queue
 * command alike. Moves between rooms of ONE shop are unchanged.
 *
 * Runs on the FULL migration chain (PGlite) up to the file before the fix, shows
 * the exploit working, applies the fix, and shows it refused. PGlite has ONE
 * connection: nothing here proves behaviour under concurrent transfers, and it
 * is not a production check.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ID,
  readMigration,
  withInjectedFailureBeforeCommit,
  TestDb,
} from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const MIGRATION = "20261130120000_block_cross_shop_stock_transfers.sql";

/** Staff of shop A who ALSO owns shop B: exactly the audited attacker. */
const X = ID(9601);
/** Staff of shop A only. */
const STAFF_A = ID(9602);
/** Owner of shop B only. */
const OWNER_B = ID(9603);
/** Member of nothing. */
const OUTSIDER = ID(9604);

const SHOP_A = ID(9610);
const SHOP_B = ID(9611);
const A_FRONT = ID(9620);
const A_BACK = ID(9621);
const B_ROOM = ID(9622);
const B_ROOM2 = ID(9623);

/** Products of shop A (10 units each in A_FRONT) and one of shop B. */
const P_MAIN = ID(9630);
const P_BEFORE = ID(9631); // exploited before the fix
const P_BEFORE_LEGACY = ID(9632); // exploited through the legacy wrapper before the fix
const P_ATOMIC = ID(9633);
const P_HIST = ID(9634);
const P_VAR = ID(9635);
const P_B = ID(9636);
const V1 = ID(9640);

const DENIED = "Not authorized for destination shop";
const NOT_FOUND = "Source product not found";

let db: TestDb;
let beforeFn: FnState;
let beforeExploit: { error?: string; id?: string };
let beforeLegacyExploit: { error?: string };
let afterFn: FnState;

interface FnState {
  acl: string;
  cfg: string | null;
  secdef: boolean;
  owner: string;
  legacy: string;
  preview: string;
}

async function fnState(): Promise<FnState> {
  const f = async (sig: string) =>
    db.one<{ acl: string; cfg: string | null; secdef: boolean; owner: string }>(
      `SELECT (SELECT string_agg(COALESCE(r.rolname, 'PUBLIC'), ',' ORDER BY r.rolname)
                 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
                 LEFT JOIN pg_roles r ON r.oid = x.grantee
                WHERE x.privilege_type = 'EXECUTE') AS acl,
              p.proconfig::text AS cfg, p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner
         FROM pg_proc p WHERE p.oid = '${sig}'::regprocedure`,
    );
  const ts = await f(
    "public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz)",
  );
  const legacy = await f(
    "public.execute_inventory_transfer(uuid, uuid, uuid, uuid, integer, timestamptz)",
  );
  const preview = await f(
    "public.preview_stock_transfer(uuid, uuid, uuid, uuid, uuid)",
  );
  return {
    ...ts,
    legacy: JSON.stringify(legacy),
    preview: JSON.stringify(preview),
  };
}

interface Args {
  product?: string;
  variant?: string | null;
  from?: string | null;
  destShop?: string | null;
  destRoom?: string;
  qty?: number;
}

/** transfer_stock as `user` (null = anon). */
async function transfer(
  user: string | null,
  id: string,
  a: Args = {},
): Promise<{ id?: string; error?: string; code?: string }> {
  const r = await runAs<{ id: string }>(
    db,
    user ? "authenticated" : "anon",
    user,
    `SELECT public.transfer_stock(
       p_transfer_id => $1::uuid, p_source_product_id => $2::uuid,
       p_variant_id => $3::uuid, p_from_room_id => $4::uuid,
       p_dest_shop_id => $5::uuid, p_dest_room_id => $6::uuid,
       p_quantity => $7::integer, p_reason => 'test', p_transfer_date => NULL
     ) AS id`,
    [
      id,
      a.product ?? P_MAIN,
      a.variant ?? null,
      a.from === undefined ? A_FRONT : a.from,
      a.destShop === undefined ? SHOP_A : a.destShop,
      a.destRoom ?? A_BACK,
      a.qty ?? 1,
    ],
  );
  return r.error ? { error: r.error, code: r.code } : { id: r.rows![0].id };
}

/** The legacy wrapper, as `user`. */
async function legacyTransfer(
  user: string,
  product: string,
  destShop: string,
  destRoom: string,
  qty = 1,
): Promise<{ id?: string; error?: string }> {
  const r = await runAs<{ id: string }>(
    db,
    "authenticated",
    user,
    `SELECT public.execute_inventory_transfer($1::uuid, NULL, $2::uuid, $3::uuid, $4::integer, NULL) AS id`,
    [product, destShop, destRoom, qty],
  );
  return r.error ? { error: r.error } : { id: r.rows![0].id };
}

const count = async (table: string, where = "true") =>
  Number(
    (
      await db.one<{ n: number }>(
        `SELECT count(*) AS n FROM public.${table} WHERE ${where}`,
      )
    ).n,
  );

/** Everything a refused or failed call must leave untouched. */
async function state() {
  const q = (sql: string) => db.query(sql);
  await db.asAdmin();
  return {
    transfers: await count("stock_transfers"),
    items: await count("stock_transfer_items"),
    ledger: await count("inventory_movements"),
    stockMovements: await count("stock_movements"),
    notifications: await count("shop_notifications"),
    shops: await count("shops"),
    products: await q(
      "SELECT id, shop_id, quantity FROM public.products ORDER BY id",
    ),
    variants: await q(
      "SELECT id, product_id, quantity FROM public.product_variants ORDER BY id",
    ),
    levels: await q(
      `SELECT shop_id, room_id, product_id, variant_id, quantity
         FROM public.inventory_levels ORDER BY room_id, product_id, variant_id NULLS FIRST`,
    ),
  };
}

const level = async (product: string, room: string) =>
  Number(
    (
      await db.one<{ n: number }>(
        `SELECT COALESCE(sum(quantity), 0) AS n FROM public.inventory_levels
          WHERE product_id = '${product}' AND room_id = '${room}'`,
      )
    ).n,
  );

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [X, "x@example.test"],
    [STAFF_A, "staff-a@example.test"],
    [OWNER_B, "owner-b@example.test"],
    [OUTSIDER, "outsider@example.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id, name) VALUES ('${SHOP_A}', 'Shop A'), ('${SHOP_B}', 'Shop B');
    INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
      ('${SHOP_A}', '${X}', 'staff'),
      ('${SHOP_A}', '${STAFF_A}', 'staff'),
      ('${SHOP_B}', '${X}', 'owner'),
      ('${SHOP_B}', '${OWNER_B}', 'owner');
    INSERT INTO public.rooms (id, shop_id, name) VALUES
      ('${A_FRONT}', '${SHOP_A}', 'Front'),
      ('${A_BACK}',  '${SHOP_A}', 'Back'),
      ('${B_ROOM}',  '${SHOP_B}', 'B room'),
      ('${B_ROOM2}', '${SHOP_B}', 'B room 2');
    INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES
      ('${P_MAIN}',          '${SHOP_A}', '${A_FRONT}', 'Tyre',            'SKU-MAIN', 'Tyres', 10),
      ('${P_BEFORE}',        '${SHOP_A}', '${A_FRONT}', 'Exploit tyre',    'SKU-EXP-1', 'Tyres', 10),
      ('${P_BEFORE_LEGACY}', '${SHOP_A}', '${A_FRONT}', 'Exploit tyre 2',  'SKU-EXP-2', 'Tyres', 10),
      ('${P_ATOMIC}',        '${SHOP_A}', '${A_FRONT}', 'Atomic tyre',     'SKU-ATOMIC', 'Tyres', 10),
      ('${P_HIST}',          '${SHOP_A}', '${A_FRONT}', 'Historic tyre',   'SKU-HIST', 'Tyres', 10),
      ('${P_VAR}',           '${SHOP_A}', '${A_FRONT}', 'Battery',         'SKU-BATT', 'Tyres', 0),
      ('${P_B}',             '${SHOP_B}', '${B_ROOM}',  'Shop B tyre',     'SKU-B', 'Tyres', 10);
    INSERT INTO public.product_variants (id, product_id, size, quantity)
      VALUES ('${V1}', '${P_VAR}', '70Ah', 5);`);

  // ── the audited attack, against the chain WITHOUT the fix ──
  beforeExploit = await transfer(X, ID(9700), {
    product: P_BEFORE,
    destShop: SHOP_B,
    destRoom: B_ROOM,
    qty: 3,
  });
  beforeLegacyExploit = await legacyTransfer(
    X,
    P_BEFORE_LEGACY,
    SHOP_B,
    B_ROOM,
    2,
  );
  beforeFn = await fnState();

  await db.exec(readMigration(MIGRATION).sql);
  afterFn = await fnState();
}, 180_000);
afterAll(async () => db?.close());

// ─── the vulnerability, shown on the unfixed chain ────────────────────────────

describe("before the fix (proves the tests exercise the real hole)", () => {
  it("staff of A who owns B could move stock from A into B through transfer_stock", () => {
    expect(beforeExploit.error, JSON.stringify(beforeExploit)).toBeUndefined();
    expect(beforeExploit.id).toBeTruthy();
  });

  it("and through the legacy execute_inventory_transfer wrapper", () => {
    expect(
      beforeLegacyExploit.error,
      JSON.stringify(beforeLegacyExploit),
    ).toBeUndefined();
  });

  it("the stock really left shop A and was created in shop B", async () => {
    expect(await level(P_BEFORE, A_FRONT)).toBe(7);
    expect(
      await count(
        "products",
        `shop_id = '${SHOP_B}' AND name = 'Exploit tyre'`,
      ),
    ).toBe(1);
    expect(await level(P_BEFORE_LEGACY, A_FRONT)).toBe(8);
  });
});

// ─── cross-shop transfers are refused ─────────────────────────────────────────

describe("after the fix: transfers between shops are refused", () => {
  it("the audited attacker (staff of A, owner of B) is refused, and nothing changes", async () => {
    const before = await state();
    const r = await transfer(X, ID(9710), {
      destShop: SHOP_B,
      destRoom: B_ROOM,
    });
    expect(r.error, JSON.stringify(r)).toBe(DENIED);
    expect(r.code).toBe("42501");
    expect(await state()).toEqual(before);
  });

  it("the same attack through the legacy execute_inventory_transfer wrapper is refused", async () => {
    const before = await state();
    const r = await legacyTransfer(X, P_MAIN, SHOP_B, B_ROOM);
    expect(r.error, JSON.stringify(r)).toBe(DENIED);
    expect(await state()).toEqual(before);
  });

  it("destination shop B with a room that belongs to shop A is refused", async () => {
    const before = await state();
    const r = await transfer(X, ID(9711), {
      destShop: SHOP_B,
      destRoom: A_BACK,
    });
    expect(r.error, JSON.stringify(r)).toBe(DENIED);
    expect(await state()).toEqual(before);
  });

  it("destination shop A with a room that belongs to shop B is refused (room, not shop, is forged)", async () => {
    const before = await state();
    const r = await transfer(X, ID(9712), {
      destShop: SHOP_A,
      destRoom: B_ROOM,
    });
    expect(r.error, JSON.stringify(r)).toBe(
      "Destination location does not belong to the destination shop",
    );
    expect(await state()).toEqual(before);
  });

  it("a NULL, unknown or random destination shop is refused", async () => {
    const before = await state();
    for (const [i, destShop] of [null, ID(9999), ID(1)].entries()) {
      const r = await transfer(X, ID(9713 + i), { destShop, destRoom: B_ROOM });
      expect(r.error, `dest ${destShop}: ${JSON.stringify(r)}`).toBe(DENIED);
    }
    expect(await state()).toEqual(before);
  });

  it("the reverse direction (B's product into A) by the same user is refused", async () => {
    const before = await state();
    const r = await transfer(X, ID(9716), {
      product: P_B,
      from: B_ROOM,
      destShop: SHOP_A,
      destRoom: A_FRONT,
    });
    expect(r.error, JSON.stringify(r)).toBe(DENIED);
    expect(await state()).toEqual(before);
  });

  it("a member of A who is not a member of B gets the SAME refusal (no membership oracle)", async () => {
    const r = await transfer(STAFF_A, ID(9717), {
      destShop: SHOP_B,
      destRoom: B_ROOM,
    });
    expect(r.error).toBe(DENIED);
  });

  it("the owner of shop B cannot pull in or push out stock of shop A", async () => {
    const before = await state();
    const r = await transfer(OWNER_B, ID(9718), {
      product: P_MAIN,
      destShop: SHOP_B,
      destRoom: B_ROOM,
    });
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });
});

// ─── authorization on the source shop ─────────────────────────────────────────

describe("after the fix: the caller must be allowed to transfer in the source shop", () => {
  it("a user who is a member of no shop learns nothing (same error as a missing product)", async () => {
    const before = await state();
    const r = await transfer(OUTSIDER, ID(9720));
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    const missing = await transfer(OUTSIDER, ID(9721), { product: ID(9998) });
    expect(missing.error).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });

  it("an unauthenticated (anon) caller is denied at the privilege check", async () => {
    const before = await state();
    const r = await transfer(null, ID(9722));
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function transfer_stock/i,
    );
    expect(await state()).toEqual(before);
  });

  it("a member of ANOTHER shop cannot transfer this shop's product even inside it", async () => {
    const before = await state();
    const r = await transfer(OWNER_B, ID(9723), { destShop: SHOP_A });
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });
});

// ─── legitimate same-shop transfers are unchanged ─────────────────────────────

describe("after the fix: moves between rooms of one shop still work", () => {
  it("staff moves stock between two rooms of their own shop: levels, history and totals", async () => {
    const id = ID(9730);
    const front = await level(P_MAIN, A_FRONT);
    const back = await level(P_MAIN, A_BACK);
    const total = await db.one<{ quantity: number }>(
      `SELECT quantity FROM public.products WHERE id = '${P_MAIN}'`,
    );
    const ledger = await count("inventory_movements");
    const transfers = await count("stock_transfers");

    expect(await transfer(STAFF_A, id, { qty: 4 })).toEqual({ id: P_MAIN });

    expect(await level(P_MAIN, A_FRONT)).toBe(front - 4);
    expect(await level(P_MAIN, A_BACK)).toBe(back + 4);
    // total stock of the product is unchanged by a room move
    expect(
      await db.one(
        `SELECT quantity FROM public.products WHERE id = '${P_MAIN}'`,
      ),
    ).toEqual(total);
    expect(await count("inventory_movements")).toBe(ledger + 2);
    expect(await count("stock_transfers")).toBe(transfers + 1);
    expect(
      await db.query(
        `SELECT movement_type, quantity, performed_by, shop_id, from_location_id, to_location_id
           FROM public.inventory_movements WHERE reference_id = '${id}' ORDER BY movement_type`,
      ),
    ).toEqual([
      {
        movement_type: "TRANSFER_IN",
        quantity: 4,
        performed_by: STAFF_A,
        shop_id: SHOP_A,
        from_location_id: A_FRONT,
        to_location_id: A_BACK,
      },
      {
        movement_type: "TRANSFER_OUT",
        quantity: -4,
        performed_by: STAFF_A,
        shop_id: SHOP_A,
        from_location_id: A_FRONT,
        to_location_id: A_BACK,
      },
    ]);
    expect(
      await db.one(
        `SELECT from_shop_id, to_shop_id, user_id FROM public.stock_transfers WHERE id = '${id}'`,
      ),
    ).toEqual({ from_shop_id: SHOP_A, to_shop_id: SHOP_A, user_id: STAFF_A });
  });

  it("the audited attacker can still move stock between rooms of shop A (same shop is fine)", async () => {
    const front = await level(P_MAIN, A_FRONT);
    expect((await transfer(X, ID(9731), { qty: 1 })).error).toBeUndefined();
    expect(await level(P_MAIN, A_FRONT)).toBe(front - 1);
  });

  it("the same works inside shop B for its own owner", async () => {
    const r = await transfer(OWNER_B, ID(9732), {
      product: P_B,
      from: B_ROOM,
      destShop: SHOP_B,
      destRoom: B_ROOM2,
      qty: 2,
    });
    expect(r, JSON.stringify(r)).toEqual({ id: P_B });
    expect(await level(P_B, B_ROOM2)).toBe(2);
  });

  it("a size variant moves between rooms of the same shop", async () => {
    const r = await transfer(STAFF_A, ID(9733), {
      product: P_VAR,
      variant: V1,
      qty: 2,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
  });

  it("the legacy wrapper still works inside one shop", async () => {
    const r = await legacyTransfer(STAFF_A, P_MAIN, SHOP_A, A_BACK, 1);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
  });

  it("replaying the creator's own same-shop transfer is idempotent and moves nothing", async () => {
    const id = ID(9734);
    expect(await transfer(STAFF_A, id)).toEqual({ id: P_MAIN });
    const after = await state();
    expect(await transfer(STAFF_A, id)).toEqual({ id: P_MAIN });
    expect(await state()).toEqual(after);
  });
});

// ─── stock rules and atomicity ────────────────────────────────────────────────

describe("after the fix: stock rules and atomicity are preserved", () => {
  it("insufficient stock is refused and nothing changes", async () => {
    const before = await state();
    const r = await transfer(STAFF_A, ID(9740), { qty: 100000 });
    expect(r.error, JSON.stringify(r)).toMatch(
      /^Insufficient stock in "Front" \(available: \d+\)$/,
    );
    expect(await state()).toEqual(before);
  });

  it("a zero, negative or missing quantity is refused", async () => {
    const before = await state();
    for (const [i, qty] of [0, -3].entries()) {
      const r = await transfer(STAFF_A, ID(9741 + i), { qty });
      expect(r.error, JSON.stringify(r)).toBe(
        "Transfer quantity must be greater than 0",
      );
    }
    expect(await state()).toEqual(before);
  });

  it("same source and destination room is refused", async () => {
    const r = await transfer(STAFF_A, ID(9744), {
      from: A_FRONT,
      destRoom: A_FRONT,
    });
    expect(r.error).toBe("Source and destination location are the same");
  });

  it("a failure AFTER the stock moved rolls everything back (no half transfer)", async () => {
    // Raise from inside the function, once the levels and the TRANSFER_OUT row
    // are already written: only a real transaction can undo that.
    const T = ID(9750);
    await db.exec(`
      CREATE FUNCTION public.zz_fail_transfer_in() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected failure after stock moved'; END $$;
      CREATE TRIGGER zz_fail_transfer_in BEFORE INSERT ON public.inventory_movements
        FOR EACH ROW WHEN (NEW.movement_type = 'TRANSFER_IN' AND NEW.reference_id = '${T}')
        EXECUTE FUNCTION public.zz_fail_transfer_in();`);
    try {
      const before = await state();
      const r = await transfer(STAFF_A, T, { product: P_ATOMIC, qty: 2 });
      expect(r.error, JSON.stringify(r)).toMatch(
        /injected failure after stock moved/,
      );
      expect(await state()).toEqual(before);
      expect(await count("stock_transfers", `id = '${T}'`)).toBe(0);
      expect(await level(P_ATOMIC, A_FRONT)).toBe(10);
    } finally {
      await db.exec(`
        DROP TRIGGER zz_fail_transfer_in ON public.inventory_movements;
        DROP FUNCTION public.zz_fail_transfer_in();`);
    }
    // and the same transfer id works afterwards
    expect(
      (await transfer(STAFF_A, T, { product: P_ATOMIC, qty: 2 })).error,
    ).toBeUndefined();
    expect(await level(P_ATOMIC, A_FRONT)).toBe(8);
  });
});

// ─── already-applied history ──────────────────────────────────────────────────

describe("after the fix: a cross-shop transfer applied BEFORE the fix is not re-run", () => {
  const T = ID(9760);

  it("its creator replaying it (e.g. an offline queue entry) gets the stored result and nothing moves", async () => {
    // A transfer exactly as the old function recorded it.
    await db.exec(`
      INSERT INTO public.stock_transfers (id, from_shop_id, to_shop_id, from_room_id, to_room_id, user_id, reason)
        VALUES ('${T}', '${SHOP_A}', '${SHOP_B}', '${A_FRONT}', '${B_ROOM}', '${X}', 'applied before the fix');
      INSERT INTO public.stock_transfer_items (transfer_id, product_id, dest_product_id, quantity)
        VALUES ('${T}', '${P_HIST}', '${P_B}', 1);`);
    const after = await state();
    const r = await transfer(X, T, {
      product: P_HIST,
      destShop: SHOP_B,
      destRoom: B_ROOM,
    });
    expect(r, JSON.stringify(r)).toEqual({ id: P_B });
    expect(await state()).toEqual(after);
  });

  it("another user cannot reuse that id to run a transfer (conflict, nothing moves)", async () => {
    const after = await state();
    const r = await transfer(STAFF_A, T, {
      product: P_HIST,
      destShop: SHOP_B,
      destRoom: B_ROOM,
    });
    expect(r.error, JSON.stringify(r)).toMatch(/^Sync conflict: /);
    expect(await state()).toEqual(after);
  });
});

// ─── no alternate path ────────────────────────────────────────────────────────

describe("after the fix: there is no other way to move stock between shops", () => {
  it("transfer_stock is the ONLY client-executable function that records a transfer", async () => {
    const rows = await db.query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
          AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
            OR has_function_privilege('anon', p.oid, 'EXECUTE'))
          AND (position('insert into public.stock_transfers' in lower(p.prosrc)) > 0
            OR position('insert into public.stock_transfer_items' in lower(p.prosrc)) > 0)
        ORDER BY 1`,
    );
    expect(rows.map((r) => r.proname)).toEqual(["transfer_stock"]);
  });

  it("the legacy wrapper is SECURITY INVOKER and only delegates to transfer_stock", async () => {
    const w = await db.one<{ secdef: boolean; src: string }>(
      `SELECT prosecdef AS secdef, prosrc AS src
         FROM pg_proc WHERE oid = 'public.execute_inventory_transfer(uuid, uuid, uuid, uuid, integer, timestamptz)'::regprocedure`,
    );
    expect(w.secdef).toBe(false);
    expect(w.src).toContain("public.transfer_stock(");
    expect(w.src.toLowerCase()).not.toMatch(/insert into|update |delete from/);
  });

  it("client roles cannot write the stock or transfer tables directly, so the function is the only door", async () => {
    const tables = [
      "products",
      "product_variants",
      "inventory_levels",
      "inventory_movements",
      "stock_movements",
      "stock_transfers",
      "stock_transfer_items",
      "transfers",
      "transfer_items",
    ];
    const rows = await db.query<{ t: string; role: string; priv: string }>(
      `SELECT t.t, r.role, p.priv
         FROM unnest($1::text[]) AS t(t)
         CROSS JOIN (VALUES ('anon'), ('authenticated')) AS r(role)
         CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv)
        WHERE has_table_privilege(r.role, ('public.' || t.t)::regclass, p.priv)`,
      [tables],
    );
    expect(rows).toEqual([]);
  });

  it("no other client-executable function takes a destination shop together with a product to move", async () => {
    // A transfer needs a source product AND a destination shop in one call.
    const rows = await db.query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
          AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
            OR has_function_privilege('anon', p.oid, 'EXECUTE'))
          AND pg_get_function_identity_arguments(p.oid) ~* 'dest(ination)?_shop|to_shop|target_shop'
        ORDER BY 1`,
    );
    // preview_stock_transfer is read-only (no INSERT/UPDATE/DELETE in its body)
    expect(rows.map((r) => r.proname)).toEqual([
      "execute_inventory_transfer",
      "preview_stock_transfer",
      "transfer_stock",
    ]);
    const preview = await db.one<{ src: string }>(
      `SELECT lower(prosrc) AS src FROM pg_proc
        WHERE oid = 'public.preview_stock_transfer(uuid, uuid, uuid, uuid, uuid)'::regprocedure`,
    );
    expect(preview.src).not.toMatch(/insert into|update public|delete from/);
  });
});

// ─── the migration itself ─────────────────────────────────────────────────────

describe("the migration", () => {
  it("leaves privileges, owner and SECURITY mode exactly as they were, and touches neither sibling function", () => {
    const { cfg: _before, ...beforeRest } = beforeFn;
    const { cfg: _after, ...afterRest } = afterFn;
    expect(afterRest).toEqual(beforeRest);
    // and those are the deployed values: not widened, not reset
    expect(afterFn.acl).toBe("authenticated,postgres,service_role");
    expect(afterFn.secdef).toBe(true);
    expect(afterFn.owner).toBe(beforeFn.owner);
  });

  it("search_path follows the SECURITY DEFINER policy (pg_temp LAST): strengthened, never weakened", () => {
    // before: 'public' alone, which still searches pg_temp FIRST for relations
    expect(beforeFn.cfg).toBe("{search_path=public}");
    // after: the policy of 20261126110000 and every definer function since
    expect(afterFn.cfg).toBe('{"search_path=public, pg_temp"}');
  });

  it("the function body carries the guard and no longer has an inter-shop branch", async () => {
    const def = await db.one<{ d: string }>(
      `SELECT pg_get_functiondef('public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz)'::regprocedure) AS d`,
    );
    expect(def.d).toContain("p_dest_shop_id IS DISTINCT FROM v_src_shop");
    expect(def.d).toContain(DENIED);
    expect(def.d).not.toContain("Incoming Transfer");
    expect(def.d).not.toContain("Inter-shop");
  });

  it("is a single atomic file: a forced failure before COMMIT leaves the old body in place", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      const oldBody = await fresh.one<{ d: string }>(
        `SELECT prosrc AS d FROM pg_proc WHERE oid = 'public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz)'::regprocedure`,
      );
      const err = await fresh.tryExec(
        withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
      );
      expect(err).toMatch(/division by zero/i);
      const still = await fresh.one<{ d: string }>(
        `SELECT prosrc AS d FROM pg_proc WHERE oid = 'public.transfer_stock(uuid, uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz)'::regprocedure`,
      );
      expect(still.d).toBe(oldBody.d);
    } finally {
      await fresh.close();
    }
  });

  it("applying it twice is harmless", async () => {
    expect(await db.tryExec(readMigration(MIGRATION).sql)).toBeNull();
    expect(await fnState()).toEqual(afterFn);
  });

  it("fails closed, naming the precondition, when the function it replaces is missing", async () => {
    const empty = await TestDb.createEmpty();
    try {
      const err = await empty.tryExec(readMigration(MIGRATION).sql);
      expect(err).toMatch(/Precondition failed/);
    } finally {
      await empty.close();
    }
  });
});
