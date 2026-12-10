/**
 * docs/supplier-purchasing-rollback.sql returns the database to its state before
 * 20261203090000 / 20261203100000: same grants, policies, constraints, columns,
 * tables and functions.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fullChainDb } from "./fullChain";
import { ID, type TestDb } from "./harness";
import { runAs, seedUsers } from "./roleHelpers";

let before: TestDb, after: TestDb;

/**
 * Admin objects (20261206100000 / 20261206110000) that LEGITIMATELY remain after the purchasing rollback:
 * they belong to later, unrelated admin migrations, and the rollback neither creates nor drops them. They
 * are excluded from the "restores the previous schema exactly" comparison and asserted present below.
 * (admin_permanently_delete_shop exists on both sides, so only its signature is compared.)
 */
const LATER_ADMIN_FUNCTIONS = [
  "_assert_platform_admin",
  "admin_get_dashboard_stats",
  "admin_list_users",
  "admin_list_shops",
  "admin_list_subscriptions",
  "admin_soft_delete_shop",
];

async function snapshot(db: TestDb) {
  await db.asAdmin();
  const q = <T>(sql: string) => db.query<T>(sql);
  return {
    grants: await q(
      "SELECT table_name, grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) p FROM information_schema.role_table_grants WHERE table_schema='public' AND table_name IN ('purchase_orders','po_items') GROUP BY 1,2 ORDER BY 1,2",
    ),
    policies: await q(
      "SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE tablename IN ('purchase_orders','po_items') ORDER BY 1,2",
    ),
    constraints: await q(
      "SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid IN ('public.po_items'::regclass,'public.purchase_orders'::regclass) ORDER BY 1,2",
    ),
    columns: await q(
      "SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('purchase_orders','po_items') ORDER BY 1,2",
    ),
    // platform_admins / admin_audit_log (20261209100000) belong to the later admin RBAC migration.
    tables: await q(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('platform_admins','admin_audit_log','ticket_notes') ORDER BY 1",
    ),
    // The internal fingerprint helpers, nine of them (20261205100000), and the six admin functions of
    // 20261206100000 / 20261206110000 (LATER_ADMIN_FUNCTIONS) belong to later, unrelated migrations: the
    // purchasing rollback neither creates nor drops them, so they are not part of this comparison.
    // Likewise the two plan-limit helpers of 20261208105000_enforce_plan_limits.sql.
    // Likewise the seven staff-permission functions of 20261210100000_staff_permissions.sql.
    // Likewise set_shop_phone and update_shop_details of 20261211100000_shop_phone.sql (shop phone / settings, unrelated to purchasing).
    functions: await q(
      `SELECT oid::regprocedure::text f FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname NOT IN ('set_shop_phone','update_shop_details','staff_permission_keys','staff_permission_default','member_can','has_shop_permission','get_my_permissions','get_member_permissions','set_member_permissions','_sub_payment_backed','block_changes_when_shop_suspended','block_variant_writes_when_shop_suspended','admin_list_tickets','admin_ticket_detail','ticket_touch','block_writes_when_shop_suspended','admin_dashboard_overview','admin_list_payments','admin_list_audit','admin_business_overview','admin_user_profile','admin_search_users','_record_expiry_event','_billing_grace','platform_admins_sync_flag','platform_admins_keep_a_super_admin','admin_audit_log_immutable','_assert_platform_admin','_assert_platform_role','_shop_limits','_user_limits','_idem_num','_idem_int','_idem_int8','_idem_uuid','_idem_hash','_sale_payload_hash','_movement_payload_hash','_payment_payload_hash','_return_payload_hash',${LATER_ADMIN_FUNCTIONS.map((f) => `'${f}'`).join(",")}) ORDER BY 1`,
    ),
    triggers: await q(
      "SELECT tgrelid::regclass::text t, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname NOT IN ('trg_zz_suspended_guard','trg_zz_suspended_change_guard','trg_zz_suspended_variant_guard','trg_ticket_touch') AND tgrelid::regclass::text LIKE 'public.%' AND tgrelid::regclass::text NOT IN ('public.platform_admins','public.admin_audit_log','public.ticket_notes') ORDER BY 1,2",
    ),
  };
}

beforeAll(async () => {
  before = await fullChainDb({ before: "20261203090000" });
  after = await fullChainDb();
}, 300_000);
afterAll(async () => {
  await before?.close();
  await after?.close();
});

describe("supplier purchasing rollback", () => {
  it("restores the previous schema exactly", async () => {
    const expected = await snapshot(before);
    const sql = readFileSync(
      resolve(__dirname, "../../docs/supplier-purchasing-rollback.sql"),
      "utf8",
    );
    await after.asAdmin();
    await after.exec(sql);
    expect(await snapshot(after)).toEqual(expected);
  });

  it("keeps the unrelated admin objects, and removes every purchasing-specific one", async () => {
    await after.asAdmin();
    const names = (
      await after.query<{ n: string }>(
        "SELECT proname AS n FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname = ANY($1)",
        [LATER_ADMIN_FUNCTIONS],
      )
    ).map((r) => r.n);
    expect(names.sort()).toEqual([...LATER_ADMIN_FUNCTIONS].sort());
    // admin_permanently_delete_shop is a pre-purchasing function: still there
    expect(
      (
        await after.query<{ t: string | null }>(
          "SELECT to_regprocedure('public.admin_permanently_delete_shop(uuid,uuid)')::text t",
        )
      )[0].t,
    ).not.toBeNull();
    const purchasing = await after.query<{ t: string }>(
      `SELECT t FROM unnest(ARRAY['suppliers','supplier_opening_balances','supplier_payments','purchase_receipts','purchase_receipt_items','inventory_costs','supplier_products','stock_targets']) t
        WHERE to_regclass('public.' || t) IS NOT NULL`,
    );
    expect(purchasing).toEqual([]);
  });
});

describe("what the rollback does to DATA (documented in supplier-purchasing-rollback.md)", () => {
  it("keeps stock and audit_logs, turns unknown costs into 0, rounds costs to 2 decimals, drops the rest", async () => {
    const db = await fullChainDb();
    try {
      const O = ID(9901),
        A = ID(9910),
        R = ID(9920),
        P = ID(9930),
        P2 = ID(9931),
        SUP = ID(9940);
      await seedUsers(db, [[O, "o@t.test"]]);
      await db.exec(`
        INSERT INTO public.shops (id,name) VALUES ('${A}','A');
        INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${O}','owner');
        INSERT INTO public.rooms (id,shop_id,name) VALUES ('${R}','${A}','Main');
        INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price,min_stock) VALUES
          ('${P}','${A}','${R}','Priced','S1','Batteries',0,100,1), ('${P2}','${A}','${R}','Unpriced','S2','Batteries',0,100,1);`);
      const call = <T = Record<string, unknown>>(
        sql: string,
        p: unknown[] = [],
      ) => runAs<T>(db, "authenticated", O, sql, p);
      expect(
        (
          await call("SELECT public.save_supplier($1::jsonb)", [
            JSON.stringify({ id: SUP, shop_id: A, name: "S" }),
          ])
        ).error,
      ).toBeUndefined();
      const PO = ID(9950);
      const r = await call(
        "SELECT public.save_restock_workspace($1,$2::jsonb)",
        [
          A,
          JSON.stringify([
            {
              purchase: {
                id: PO,
                supplier_id: SUP,
                location_id: R,
                status: "ordered",
                invoice_reference: "INV-1",
                invoice_status: "LOST",
              },
              items: [
                { product_id: P, quantity: 2, unit_cost: "12.3456" },
                { product_id: P2, quantity: 3, cost_unknown: true },
              ],
              make_preferred: true,
            },
          ]),
        ],
      );
      expect(r.error).toBeUndefined();
      expect(
        (await call("SELECT public.set_product_target_stock($1,$2,40)", [A, P]))
          .error,
      ).toBeUndefined();
      const items = (
        await call<{ id: string; product_id: string }>(
          "SELECT id, product_id FROM public.po_items WHERE po_id=$1",
          [PO],
        )
      ).rows!;
      expect(
        (
          await call("SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
            A,
            PO,
            ID(9960),
            JSON.stringify(items.map((i) => ({ item_id: i.id, quantity: 1 }))),
          ])
        ).error,
      ).toBeUndefined();

      await db.asAdmin();
      const stockBefore = (
        await db.query<{ n: number }>(
          "SELECT COALESCE(sum(quantity),0)::int n FROM public.inventory_levels",
        )
      )[0].n;
      const auditBefore = (
        await db.query<{ n: number }>(
          "SELECT count(*)::int n FROM public.audit_logs WHERE entity_id=$1",
          [PO],
        )
      )[0].n;
      expect(stockBefore).toBe(2);
      expect(auditBefore).toBeGreaterThanOrEqual(3);

      await db.exec(
        readFileSync(
          resolve(__dirname, "../../docs/supplier-purchasing-rollback.sql"),
          "utf8",
        ),
      );

      const rows = await db.query<{ product_id: string; unit_cost: string }>(
        "SELECT product_id, unit_cost::text FROM public.po_items WHERE po_id=$1 ORDER BY product_id",
        [PO],
      );
      expect(
        Object.fromEntries(rows.map((x) => [x.product_id, x.unit_cost])),
      ).toEqual({ [P]: "12.35", [P2]: "0.00" }); // rounded; unknown became 0
      expect(
        (
          await db.query<{ n: number }>(
            "SELECT COALESCE(sum(quantity),0)::int n FROM public.inventory_levels",
          )
        )[0].n,
      ).toBe(stockBefore); // stock kept
      expect(
        (
          await db.query<{ n: number }>(
            "SELECT count(*)::int n FROM public.audit_logs WHERE entity_id=$1",
            [PO],
          )
        )[0].n,
      ).toBe(auditBefore); // audit rows stay
      expect(
        (
          await db.query<{ n: number }>(
            "SELECT count(*)::int n FROM public.inventory_movements",
          )
        )[0].n,
      ).toBeGreaterThan(0);
      const gone = await db.query<{ t: string | null }>(
        `SELECT to_regclass('public.supplier_products')::text t UNION ALL SELECT to_regclass('public.suppliers')::text UNION ALL
         SELECT to_regclass('public.supplier_payments')::text UNION ALL SELECT to_regclass('public.inventory_costs')::text`,
      );
      expect(gone.every((g) => g.t === null)).toBe(true);
      const cols = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND
          ((table_name='products' AND column_name='target_stock') OR
           (table_name='purchase_orders' AND column_name IN ('invoice_reference','invoice_status','invoice_date','batch_id','supplier_id','grand_total')))`,
      );
      expect(cols).toHaveLength(0);
    } finally {
      await db.close();
    }
  }, 300_000);
});
