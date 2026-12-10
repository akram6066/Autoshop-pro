/**
 * Migration-chain smoke test: EVERY migration from the feature start
 * (20261107140000) to the latest file in supabase/migrations is applied, in
 * filename order, onto the baseline schema, exactly as the CLI would apply
 * them, and the final database is exercised end to end:
 *
 *   sale (any staff price) -> payment (overpayment = credit) -> credit sale ->
 *   return (refund derived from the sale, credited to the sale's customer) ->
 *   void -> price gate (manage_product) -> variant RPCs
 *
 * so a new migration that breaks, or silently replaces, a function another
 * migration relies on is caught here, not only in the per-migration suites.
 *
 * Migrations whose prerequisites do not exist in the PGlite baseline (they
 * touch Supabase-only tables of the subscription / billing subsystem) are
 * listed in NOT_LOADABLE with the reason. The list is closed: a NEW migration
 * file must either apply or be added to it consciously, so nothing is skipped
 * silently.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import {
  TestDb,
  FEATURE_FIRST_MIGRATION,
  MIGRATIONS_DIR,
  readMigration,
  ID,
  U_A,
  SHOP_A,
  R_FRONT,
  P,
  S_A,
  SI_A,
} from "./harness";

/** Migration -> why the PGlite baseline cannot apply it. */
const BILLING =
  "needs the subscription / billing tables (subscriptions, subscription_plans, ...) that the PGlite baseline does not model";
const NOT_LOADABLE: Record<string, string> = {
  "20261114120000_atomic_mpesa_payment_confirmation.sql": BILLING,
  "20261114150000_mpesa_verification_and_expiry_race.sql": `${BILLING} (also requires 20261114120000)`,
  "20261120000000_phase_a_subscription_expand.sql": BILLING,
  "20261120000100_phase_a_concurrent_indexes.sql": BILLING,
  "20261120000200_phase_a_entitlement_resolvers.sql": BILLING,
  // Replaces the limit triggers and shop/invite RPCs with versions that read subscription_plans
  // through the entitlement resolver; covered on the subscription chain by planLimits.db.test.ts.
  // Redefines confirm_mpesa_payment to also write the invoice and ledger event; covered by billingLedger.db.test.ts.
  // Adds expiry ledger events to expire_stale_subscriptions; covered by billingLedger.db.test.ts.
  // Changes two COALESCE defaults inside the entitlement resolver; covered by entitlementResolver.db.test.ts.
  "20261208150000_rename_big_companies_to_business.sql": `${BILLING} (UPDATE on subscription_plans)`,
  "20261209100000_admin_rbac_and_audit.sql": `${BILLING} (also needs profiles.is_admin; covered by adminRbac.db.test.ts)`,
  "20261209110000_admin_suspension_and_overview.sql": `${BILLING} (also needs the admin RBAC migration and the full table set; covered by adminSuspension.db.test.ts and the full chain)`,
  "20261209120000_support_centre.sql": `${BILLING} (also needs contact_inquiries and the admin RBAC migration; covered by adminSupport.db.test.ts and the full chain)`,
  "20261209130000_revenue_backed_by_payments.sql": `${BILLING} (also needs the overview function and mpesa_payments; covered by adminRevenue.db.test.ts and the full chain)`,
  "20261209140000_suspension_covers_changes.sql": `${BILLING} (needs the full table set; covered by adminSuspensionCoverage.db.test.ts and the full chain)`,
  "20261210100000_staff_permissions.sql":
    "patches ~30 functions and policies of the supplier / purchasing, audit and customer subsystems that the PGlite baseline does not model, and refuses to run (by design) when any is missing (covered by staffPermissions.db.test.ts on the full chain)",
  "20261209180000_admin_user_profile.sql": `${BILLING} (read-only admin function that needs the RBAC and shop tables; covered by adminUserProfile.db.test.ts and the full chain)`,
  "20261209170000_business_360_overview.sql": `${BILLING} (replaces admin_business_overview, which needs the RBAC/overview migrations; covered by adminBusinessOverview.db.test.ts and the full chain)`,
  "20261209160000_shop_delete_platform_roles.sql": `${BILLING} (needs platform_admins from the RBAC migration; covered by adminShopDeleteAuthorization.db.test.ts and the full chain)`,
  "20261209150000_audit_hardening.sql": `${BILLING} (needs admin_audit_log from the RBAC migration; covered by adminAuditHardening.db.test.ts and the full chain)`,
  "20261208160000_billing_grace_period.sql": `${BILLING} (also requires Phase A entitlement resolvers)`,
  "20261208140000_resolver_staff_fallback.sql": `${BILLING} (also requires Phase A entitlement resolvers)`,
  "20261208120000_expiry_ledger_events.sql": `${BILLING} (also requires Phase A ledger tables)`,
  "20261208110000_billing_ledger_on_payment.sql": `${BILLING} (also requires Phase A ledger tables)`,
  "20261208105000_enforce_plan_limits.sql": `${BILLING} (also requires the entitlement resolvers)`,
  // Names ~35 functions across the invite, billing, audit and report subsystems;
  // it refuses to run (by design) when any is missing. Tested end to end on the
  // FULL chain by functionSecurityPhase2.db.test.ts.
  "20261126110000_function_execute_and_search_path_hardening.sql":
    "needs shop_invites, subscriptions, audit_logs, admin_logs and the report functions that the PGlite baseline does not model (covered by functionSecurityPhase2.db.test.ts on the full chain)",
  // Names products_staff_view, mv_sales_daily, transfers and other relations the
  // PGlite baseline does not model; tested on the FULL chain by rlsTableAccessPhase3.db.test.ts.
  "20261126120000_rls_and_table_access_hardening.sql":
    "needs products_staff_view, mv_sales_daily, transfers, audit_logs and other relations that the PGlite baseline does not model (covered by rlsTableAccessPhase3.db.test.ts on the full chain)",
  // Phase 4 fixes: each replaces a function the PGlite baseline does not model and
  // refuses to run otherwise; covered on the full chain by their own suites.
  "20261126130000_fix_get_shop_team_ambiguous_user_id.sql":
    "needs get_shop_team (defined in 006, not modelled by the PGlite baseline); covered by getShopTeam.db.test.ts",
  "20261126131000_expire_stale_invites_in_prune.sql":
    "needs prune_old_data and shop_invites (not modelled by the PGlite baseline); covered by inviteExpiry.db.test.ts",
  "20261126134000_one_pending_invite_per_shop_email.sql":
    "needs shop_invites and its 020 unique constraint (not modelled by the PGlite baseline); covered by inviteUniqueness.db.test.ts",
  "20261126133000_invitee_sees_only_unexpired_invites.sql":
    "needs shop_invites and its jwt-email policy (not modelled by the PGlite baseline); covered by inviteVisibility.db.test.ts",
  "20261126132000_harden_log_security_event.sql":
    "needs log_security_event and audit_logs (not modelled by the PGlite baseline); covered by logSecurityEventHardening.db.test.ts",
  // Fail-closed preconditions name stock_transfers / stock_transfer_items, which
  // the PGlite baseline does not model; tested on the FULL chain (and its exact
  // refusal when they are missing) by crossShopTransferBlock.db.test.ts.
  // Extend the production purchase_orders / po_items tables and po_status enum and
  // need is_shop_owner(); none exist in the PGlite baseline. Tested end to end on the
  // FULL chain by supplierPurchasing.db.test.ts.
  "20261203090000_purchase_status_values.sql":
    "needs the po_status enum (001_schema, not modelled by the PGlite baseline); covered by supplierPurchasing.db.test.ts",
  "20261203100000_suppliers_purchases_costing.sql":
    "needs purchase_orders, po_items, po_status and is_shop_owner (not modelled by the PGlite baseline); covered by supplierPurchasing.db.test.ts",
  "20261203110000_purchasing_hardening.sql":
    "builds on the purchasing tables (not modelled by the PGlite baseline); covered by purchasingHardening.db.test.ts",
  "20261203120000_restock_workflow.sql":
    "builds on the purchasing tables (not modelled by the PGlite baseline); covered by restockWorkflow.db.test.ts",
  "20261203130000_invoice_lifecycle.sql":
    "builds on the purchasing tables (not modelled by the PGlite baseline); covered by invoiceLifecycle.db.test.ts",
  "20261203140000_restock_corrections.sql":
    "builds on the purchasing tables (not modelled by the PGlite baseline); covered by restockCorrections.db.test.ts",
  // Purchasing follow-ups (opening balances, per-shop switch, atomic save+receive). They build on
  // the purchasing tables / enum / is_shop_owner and on the real shops grants, none of which the
  // PGlite baseline models; covered on the FULL chain by the Docker PG17 suite.
  "20261207100000_supplier_opening_balances.sql":
    "needs suppliers and the purchasing functions (not modelled by the PGlite baseline); covered by supplierOpeningBalances.docker.test.ts",
  "20261207110000_shop_purchasing_switch.sql":
    "its fail-closed check reads the real shops grants, which the PGlite baseline does not reproduce; covered by purchasingSwitch.docker.test.ts",
  "20261211100000_shop_phone.sql":
    "its fail-closed check reads the real shops grants, which the PGlite baseline does not reproduce; covered on the FULL chain by shopPhone.db.test.ts",
  "20261208100000_supplier_product_summary.sql":
    "reads the purchasing tables and is_shop_owner (not modelled by the PGlite baseline); covered by supplierProductSummary.docker.test.ts",
  "20261207120000_record_received_purchase.sql":
    "needs the po_status enum and save/receive_purchase (not modelled by the PGlite baseline); covered by recordReceivedPurchase.docker.test.ts",
  // Admin trash / delete hardening and paginated admin queries. Their fail-closed preconditions
  // (kept as written) name the purchasing and restock tables of 20261203100000..140000, which this
  // baseline does not model (listed above), and public.admin_logs, which 044_admin.sql creates
  // BEFORE the feature start (20261107140000), so this chain never applies it. Applied in order,
  // after every one of those prerequisites, and exercised on the FULL chain (001_schema onward) by
  // adminShopDelete.db.test.ts / adminShopDeleteFullChain.db.test.ts.
  "20261206100000_admin_trash_delete_and_soft_delete_hardening.sql":
    "needs the purchasing tables (20261203100000..140000, not modelled here) and public.admin_logs (044_admin, before the feature start); covered by adminShopDeleteFullChain.db.test.ts on the full chain",
  "20261206110000_admin_paginated_queries_and_indexes.sql":
    "indexes public.admin_logs (044_admin, before the feature start) and the subscriptions / purchasing tables (not modelled here); it is APPLIED in order on the full chain by every full-chain suite, but its functions have no behaviour test yet",
  "20261130120000_block_cross_shop_stock_transfers.sql":
    "needs stock_transfers and stock_transfer_items (not modelled by the PGlite baseline); covered by crossShopTransferBlock.db.test.ts and transferStockAuthorization.db.test.ts",
};

/**
 * Objects of the real project that the baseline does not model, created before
 * the chain (profiles for the admin lockdown / price gate, columns and tables
 * that earlier, pre-feature migrations added in production).
 */
const PRELUDE = `
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS is_archived    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at    timestamptz,
  ADD COLUMN IF NOT EXISTS archive_reason text,
  ADD COLUMN IF NOT EXISTS price          numeric NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS public.shop_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, title text, message text);
DO $$ BEGIN
  CREATE TYPE public.user_role AS ENUM ('owner', 'staff');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY, is_admin boolean DEFAULT false, shop_id uuid, role public.user_role, full_name text
);
-- pre-feature transfer tables referenced by the variant RPCs
CREATE TABLE IF NOT EXISTS public.stock_transfer_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), variant_id uuid);
CREATE TABLE IF NOT EXISTS public.transfer_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), variant_id uuid);
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS payment_method   text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS synced           boolean,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS idempotency_key  text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_number   text,
  ADD COLUMN IF NOT EXISTS status           text NOT NULL DEFAULT 'completed';
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS original_price  numeric,
  ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.customer_payments
  ADD COLUMN IF NOT EXISTS note       text,
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
`;

const chain = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql") && f >= FEATURE_FIRST_MIGRATION)
  .sort();

let db: TestDb;
const applied: string[] = [];
const failures: Array<{ file: string; error: string }> = [];

beforeAll(async () => {
  db = await TestDb.create([]);
  await db.asAdmin();
  await db.exec(PRELUDE);
  await db.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  for (const file of chain) {
    if (NOT_LOADABLE[file]) continue;
    try {
      await db.exec(readMigration(file).sql);
      applied.push(file);
    } catch (e) {
      failures.push({ file, error: (e as Error).message });
    }
  }
}, 240_000);
afterAll(async () => db?.close());

describe("the migration chain", () => {
  it("every migration from the feature start applies in order (or is a consciously listed exception)", () => {
    expect(failures).toEqual([]);
    expect(applied.length + Object.keys(NOT_LOADABLE).length).toBe(
      chain.length,
    );
  });

  it("the exception list only names migrations that exist", () => {
    for (const f of Object.keys(NOT_LOADABLE)) expect(chain).toContain(f);
  });

  it("the latest definitions are the ones in place (not an earlier body re-created by a later file)", async () => {
    const rows = await db.query<{ fn: string; ok: boolean }>(
      `SELECT proname AS fn,
              CASE proname
                WHEN 'record_sale'              THEN position('sales-integrity:begin' in prosrc) > 0
                WHEN 'record_customer_payment'  THEN position('sales-integrity:begin' in prosrc) > 0
                WHEN 'process_customer_return'  THEN position('sales-integrity:begin' in prosrc) > 0
                WHEN 'manage_product'           THEN position('Only owners can set prices' in prosrc) > 0 AND position('COALESCE(v_caller_is_admin, false)' in prosrc) > 0
                WHEN 'update_product_variant'   THEN position('Only owners can change prices' in prosrc) > 0
                WHEN 'create_product_variants'  THEN position('Only owners can set a variant price' in prosrc) > 0
              END AS ok
         FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('record_sale','record_customer_payment','process_customer_return','manage_product','update_product_variant','create_product_variants')`,
    );
    expect(rows.map((r) => r.fn).sort()).toEqual([
      "create_product_variants",
      "manage_product",
      "process_customer_return",
      "record_customer_payment",
      "record_sale",
      "update_product_variant",
    ]);
    for (const r of rows) expect(r.ok, r.fn).toBe(true);
  });
});

describe("end to end on the final database", () => {
  const U_OWNER = ID(3);
  const CUST = ID(9501);
  let n = 9600;
  const nid = () => ID(++n);

  async function call(user: string, sql: string, params: unknown[]) {
    await db.asUser(user);
    try {
      const rows = await db.query<{ r: unknown }>(sql, params);
      return { value: rows[0]?.r };
    } catch (e) {
      await db.exec("ROLLBACK").catch(() => undefined);
      return { error: (e as Error).message };
    } finally {
      await db.asAdmin();
    }
  }
  const sale = (sale: Record<string, unknown>, items: unknown[]) =>
    call(U_A, "SELECT public.record_sale($1::jsonb, $2::jsonb) AS r", [
      JSON.stringify(sale),
      JSON.stringify(items),
    ]);
  const balance = async () =>
    Number(
      (
        await db.one<{ b: string }>(
          `SELECT balance::text AS b FROM public.customers WHERE id = '${CUST}'`,
        )
      ).b,
    );

  beforeAll(async () => {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO auth.users VALUES ('${U_OWNER}') ON CONFLICT DO NOTHING;
       INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_OWNER}', 'owner') ON CONFLICT DO NOTHING;
       -- Every real auth user has a profiles row. (manage_product reads is_admin with
       -- SELECT ... INTO, which is NULL when the row is missing; see the audit notes.)
       INSERT INTO public.profiles (id, is_admin) VALUES ('${U_A}', false), ('${U_OWNER}', false) ON CONFLICT DO NOTHING;
       INSERT INTO public.customers (id, shop_id, name, balance) VALUES ('${CUST}', '${SHOP_A}', 'Smoke', 0);
       SELECT set_config('app.skip_level_sync', 'on', false);
       UPDATE public.products SET quantity = 500, price = 100 WHERE id = '${P}';
       UPDATE public.inventory_levels SET quantity = 500 WHERE product_id = '${P}' AND room_id = '${R_FRONT}';
       UPDATE public.inventory_levels SET quantity = 0 WHERE product_id = '${P}' AND room_id <> '${R_FRONT}';
       SELECT set_config('app.skip_level_sync', 'off', false);`,
    );
  });

  it("staff sell above and below catalog; the sale is validated and completed", async () => {
    const id = nid();
    const r = await sale(
      {
        id,
        shop_id: SHOP_A,
        total_amount: 60 + 2 * 300,
        amount_paid: 660,
        payment_method: "cash",
        status: "voided",
      },
      [
        {
          product_id: P,
          room_id: R_FRONT,
          quantity: 1,
          unit_price: 60,
          original_price: 100,
          override_reason: "discount",
        },
        {
          product_id: P,
          room_id: R_FRONT,
          quantity: 2,
          unit_price: 300,
          original_price: 100,
          override_reason: "markup",
        },
      ],
    );
    expect(r.error).toBeUndefined();
    expect(
      (
        await db.one<{ status: string }>(
          `SELECT status FROM public.sales WHERE id = '${id}'`,
        )
      ).status,
    ).toBe("completed");
  });

  it("an invalid sale is refused by the final function", async () => {
    const r = await sale(
      { id: nid(), shop_id: SHOP_A, total_amount: 0, amount_paid: 0 },
      [],
    );
    expect(r.error).toMatch(/^Invalid sale: it has no items/);
  });

  it("payment, overpayment (credit), credit sale, return and void keep ONE consistent balance", async () => {
    await call(U_A, "SELECT public.record_customer_payment($1::jsonb) AS r", [
      JSON.stringify({
        id: nid(),
        shop_id: SHOP_A,
        customer_id: CUST,
        amount: 500,
      }),
    ]);
    expect(await balance()).toBe(500); // no debt: all of it is credit

    const creditSale = nid();
    expect(
      (
        await sale(
          {
            id: creditSale,
            shop_id: SHOP_A,
            customer_id: CUST,
            total_amount: 200,
            amount_paid: 0,
            payment_method: "credit",
          },
          [{ product_id: P, room_id: R_FRONT, quantity: 2, unit_price: 100 }],
        )
      ).error,
    ).toBeUndefined();
    expect(await balance()).toBe(300); // credit used

    // refund: derived from the sale line, credited to the sale's customer
    const item = await db.one<{ id: string }>(
      `SELECT id FROM public.sale_items WHERE sale_id = '${creditSale}'`,
    );
    const bad = await call(
      U_A,
      "SELECT public.process_customer_return($1::jsonb) AS r",
      [
        JSON.stringify({
          id: nid(),
          shop_id: SHOP_A,
          product_id: P,
          quantity: 1,
          refund_amount: 101,
          sale_id: creditSale,
          sale_item_id: item.id,
          customer_id: CUST,
        }),
      ],
    );
    expect(bad.error).toMatch(/refund cannot exceed 100/);
    const ok = await call(
      U_A,
      "SELECT public.process_customer_return($1::jsonb) AS r",
      [
        JSON.stringify({
          id: nid(),
          shop_id: SHOP_A,
          product_id: P,
          quantity: 1,
          refund_amount: 100,
          sale_id: creditSale,
          sale_item_id: item.id,
        }),
      ],
    );
    expect(ok.error).toBeUndefined();
    expect(await balance()).toBe(400);

    // a sale that has a return cannot be voided; a clean one can
    expect(
      (
        await call(U_OWNER, "SELECT public.void_sale($1, $2) AS r", [
          creditSale,
          SHOP_A,
        ])
      ).error,
    ).toMatch(/returned/);
    const clean = nid();
    await sale(
      {
        id: clean,
        shop_id: SHOP_A,
        customer_id: CUST,
        total_amount: 100,
        amount_paid: 40,
        payment_method: "partial",
      },
      [{ product_id: P, room_id: R_FRONT, quantity: 1, unit_price: 100 }],
    );
    expect(await balance()).toBe(340);
    expect(
      (
        await call(U_OWNER, "SELECT public.void_sale($1, $2) AS r", [
          clean,
          SHOP_A,
        ])
      ).error,
    ).toBeUndefined();
    expect(await balance()).toBe(400);
  });

  it("the product price gate and the variant price rule are in force on the same database", async () => {
    const staffPriced = await call(
      U_A,
      "SELECT public.manage_product('INSERT', $1::jsonb) AS r",
      [
        JSON.stringify({
          id: nid(),
          shop_id: SHOP_A,
          name: "Priced",
          sku: "S-1",
          category: "tires",
          price: 500,
          room_id: R_FRONT,
        }),
      ],
    );
    expect(staffPriced.error).toMatch(/Only owners can set prices/);
    const staffZero = await call(
      U_A,
      "SELECT public.manage_product('INSERT', $1::jsonb) AS r",
      [
        JSON.stringify({
          id: nid(),
          shop_id: SHOP_A,
          name: "Unpriced",
          sku: "S-2",
          category: "tires",
          room_id: R_FRONT,
        }),
      ],
    );
    expect(staffZero.error).toBeUndefined();
  });

  it("the seeded sale, item and customer of the baseline are untouched by the chain (existing data)", async () => {
    const s = await db.one<{ total_amount: string; status: string }>(
      `SELECT total_amount::text, status FROM public.sales WHERE id = '${S_A}'`,
    );
    expect(Number(s.total_amount)).toBe(3000);
    expect(s.status).toBe("completed");
    expect(
      Number(
        (
          await db.one<{ q: number }>(
            `SELECT quantity AS q FROM public.sale_items WHERE id = '${SI_A}'`,
          )
        ).q,
      ),
    ).toBe(20);
  });
});
