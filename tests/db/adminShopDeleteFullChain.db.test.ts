/**
 * Full-chain verification of 20261206100000_admin_trash_delete_and_soft_delete_hardening.sql
 * against ALL migrations (including Dec 3 suppliers, purchases, receipts, payments,
 * inventory_costs, supplier_products, and stock_targets).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const ADMIN = ID(8801);
const OWNER = ID(8802);
const OTHER = ID(8803);

let db: TestDb;
let seq = 1;
const nid = () => ID(8500000 + seq++);

async function admin<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await db.asAdmin();
  return db.query<T>(sql, params);
}

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [ADMIN, "admin-trash@test.local"],
    [OWNER, "owner-trash@test.local"],
    [OTHER, "other-trash@test.local"],
  ]);
  // Admin authority now lives in platform_admins (its trigger mirrors profiles.is_admin).
  await admin(
    "INSERT INTO public.platform_admins (user_id, role) VALUES ($1, 'super_admin')",
    [ADMIN],
  );
});

afterAll(async () => {
  await db?.close();
});

describe("admin_permanently_delete_shop & admin_soft_delete_shop on full chain", () => {
  it("knows every foreign key into shops and shop entity tables across the entire schema", async () => {
    const handled = new Set([
      "customer_payments",
      "customer_returns",
      "customers",
      "inventory_costs",
      "inventory_levels",
      "inventory_movements",
      "po_items",
      "product_variants",
      "products",
      "purchase_orders",
      "purchase_receipt_items",
      "purchase_receipts",
      "rooms",
      "sale_items",
      "sales",
      "shop_invites",
      "shop_members",
      "shop_notifications",
      "stock_movements",
      "stock_targets",
      "stock_transfer_items",
      "stock_transfers",
      "supplier_opening_balances",
      "supplier_payments",
      "supplier_products",
      "suppliers",
      "sync_queue",
      "transfer_items",
      "transfers",
      "audit_logs",
      // Preserved by SET NULL
      // contact_inquiries.shop_id (support tickets): the ticket outlives the business with
      // shop_id cleared; proven in adminSupport.db.test.ts.
      "contact_inquiries",
      "admin_logs",
      "profiles",
      "shops",
    ]);

    const fk = await admin<{ child: string; parent: string }>(
      `SELECT c.conrelid::regclass::text child, c.confrelid::regclass::text parent
         FROM pg_constraint c
        WHERE c.contype = 'f'
          AND c.connamespace = 'public'::regnamespace
          AND c.confrelid::regclass::text IN (
            'shops','products','product_variants','rooms','sales','sale_items',
            'customers','purchase_orders','po_items','suppliers','purchase_receipts',
            'stock_transfers','transfers'
          )`,
    );
    const unknown = fk.filter(
      (f) => !handled.has(f.child.replace(/^public\./, "")),
    );
    expect(unknown).toEqual([]);
  });

  it("soft-deletes a shop, reroutes profiles.shop_id, and permanently deletes all purchasing/restock rows", async () => {
    const shopA = nid();
    const shopB = nid();
    const roomA = nid();
    const roomB = nid();
    const prodA = nid();
    const receiptId = nid();
    const paymentId = nid();

    await admin(
      "ALTER TABLE public.rooms DISABLE TRIGGER trg_check_room_limit",
    );
    await admin(
      "INSERT INTO public.shops (id, name) VALUES ($1, 'TrashShopA'), ($2, 'LiveShopB')",
      [shopA, shopB],
    );
    await admin(
      "INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ($1, $3, 'owner'), ($2, $3, 'owner')",
      [shopA, shopB, OWNER],
    );
    await admin("UPDATE public.profiles SET shop_id = $1 WHERE id = $2", [
      shopA,
      OWNER,
    ]);
    await admin(
      "INSERT INTO public.rooms (id, shop_id, name) VALUES ($1, $3, 'Store A'), ($2, $4, 'Store B')",
      [roomA, roomB, shopA, shopB],
    );
    await admin(
      "INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES ($1, $2, $3, 'Brake Pad', 'BP-1', 'Brakes', 0)",
      [prodA, shopA, roomA],
    );

    // Exercise Dec 3 purchasing, receipts, payments, costs, supplier_products & stock_targets
    const supRes = await runAs<{ id: string }>(
      db,
      "authenticated",
      OWNER,
      "SELECT public.save_supplier($1::jsonb) AS id",
      [JSON.stringify({ shop_id: shopA, name: "Nairobi Parts Ltd" })],
    );
    expect(supRes.error).toBeUndefined();
    const supId = supRes.rows![0].id;

    const poRes = await runAs<{ id: string }>(
      db,
      "authenticated",
      OWNER,
      "SELECT public.save_purchase($1::jsonb, $2::jsonb) AS id",
      [
        JSON.stringify({
          shop_id: shopA,
          supplier_id: supId,
          location_id: roomA,
          status: "ordered",
        }),
        JSON.stringify([
          { product_id: prodA, quantity: 5, unit_cost: "100.00" },
        ]),
      ],
    );
    expect(poRes.error).toBeUndefined();
    const poId = poRes.rows![0].id;

    const poItemRows = await admin<{ id: string }>(
      "SELECT id FROM public.po_items WHERE po_id = $1",
      [poId],
    );
    const poItemId = poItemRows[0].id;

    const recRes = await runAs(
      db,
      "authenticated",
      OWNER,
      "SELECT public.receive_purchase($1, $2, $3, $4::jsonb)",
      [
        shopA,
        poId,
        receiptId,
        JSON.stringify([{ item_id: poItemId, quantity: 5 }]),
      ],
    );
    expect(recRes.error).toBeUndefined();

    const payRes = await runAs(
      db,
      "authenticated",
      OWNER,
      "SELECT public.record_supplier_payment($1::jsonb)",
      [
        JSON.stringify({
          id: paymentId,
          shop_id: shopA,
          supplier_id: supId,
          purchase_id: poId,
          amount: "200.00",
          method: "cash",
        }),
      ],
    );
    expect(payRes.error).toBeUndefined();

    const tgtRes = await runAs(
      db,
      "authenticated",
      OWNER,
      "SELECT public.set_stock_target($1, $2, $3, NULL, 20)",
      [shopA, roomA, prodA],
    );
    expect(tgtRes.error).toBeUndefined();

    // 1. Soft-delete shopA via admin_soft_delete_shop -> reroutes OWNER's active shop to shopB
    const softRes = await runAs<{ r: Record<string, unknown> }>(
      db,
      "service_role",
      null,
      "SELECT public.admin_soft_delete_shop($1, $2) AS r",
      [shopA, ADMIN],
    );
    expect(softRes.error).toBeUndefined();
    expect(softRes.rows![0].r).toMatchObject({
      status: "trashed",
      profiles_rerouted: 1,
    });

    const ownerProfile = await admin<{ shop_id: string | null }>(
      "SELECT shop_id FROM public.profiles WHERE id = $1",
      [OWNER],
    );
    expect(ownerProfile[0].shop_id).toBe(shopB);

    // 2. Permanently delete shopA -> deletes all purchasing, receipt, payment, cost, target, ledger, room & shop rows
    const delRes = await runAs<{
      r: { status: string; counts: Record<string, number> };
    }>(
      db,
      "service_role",
      null,
      "SELECT public.admin_permanently_delete_shop($1, $2) AS r",
      [shopA, ADMIN],
    );
    expect(delRes.error).toBeUndefined();
    expect(delRes.rows![0].r.status).toBe("deleted");
    expect(delRes.rows![0].r.counts).toMatchObject({
      suppliers: 1,
      purchase_orders: 1,
      po_items: 1,
      purchase_receipts: 1,
      purchase_receipt_items: 1,
      supplier_payments: 1,
      supplier_products: 1,
      inventory_costs: 1,
      stock_targets: 1,
    });

    for (const tbl of [
      "shops",
      "suppliers",
      "purchase_orders",
      "purchase_receipts",
      "supplier_payments",
      "supplier_products",
      "inventory_costs",
      "stock_targets",
      "inventory_movements",
      "products",
      "rooms",
      "audit_logs",
    ]) {
      const col = tbl === "shops" ? "id" : "shop_id";
      const cnt = await admin<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${tbl} WHERE ${col} = $1`,
        [shopA],
      );
      expect(Number(cnt[0].n), `${tbl} rows left behind`).toBe(0);
    }
  });

  it("enforces service_role-only grants and returns accurate paginated admin RPC results", async () => {
    for (const sig of [
      "public.admin_soft_delete_shop(uuid, uuid)",
      "public.admin_get_dashboard_stats(uuid)",
      "public.admin_list_users(uuid, text, integer, integer)",
      "public.admin_list_shops(uuid, boolean, integer, integer)",
      "public.admin_list_subscriptions(uuid, integer, integer)",
    ]) {
      const priv = await admin<{
        anon: boolean;
        authed: boolean;
        svc: boolean;
      }>(
        `SELECT has_function_privilege('anon', $1::regprocedure, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS authed,
                has_function_privilege('service_role', $1::regprocedure, 'EXECUTE') AS svc`,
        [sig],
      );
      expect(priv[0], sig).toEqual({ anon: false, authed: false, svc: true });
    }

    // Non-admin user id is rejected inside the RPC body even when called as service_role
    const denied = await runAs(
      db,
      "service_role",
      null,
      "SELECT public.admin_list_users($1, '', 1, 10)",
      [OWNER],
    );
    expect(denied.code).toBe("42501");

    const stats = await runAs<{ r: Record<string, unknown> }>(
      db,
      "service_role",
      null,
      "SELECT public.admin_get_dashboard_stats($1) AS r",
      [ADMIN],
    );
    expect(stats.error).toBeUndefined();
    expect(Number(stats.rows![0].r.totalUsers)).toBeGreaterThanOrEqual(3);

    const users = await runAs<{
      r: { total: number; rows: Array<{ email: string }> };
    }>(
      db,
      "service_role",
      null,
      "SELECT public.admin_list_users($1, 'owner-trash', 1, 10) AS r",
      [ADMIN],
    );
    expect(users.error).toBeUndefined();
    expect(users.rows![0].r.total).toBe(1);
    expect(users.rows![0].r.rows[0].email).toBe("owner-trash@test.local");

    const shops = await runAs<{
      r: { activeCount: number; deletedCount: number; rows: unknown[] };
    }>(
      db,
      "service_role",
      null,
      "SELECT public.admin_list_shops($1, false, 1, 10) AS r",
      [ADMIN],
    );
    expect(shops.error).toBeUndefined();
    expect(shops.rows![0].r.activeCount).toBeGreaterThanOrEqual(1);
  });
});
