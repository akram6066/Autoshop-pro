/**
 * PostgreSQL 17 (real Supabase image) — platform and catalog invariants of the
 * FULL migration chain. These pin what Phase 6 established on a real server, so a
 * later migration that regresses them fails here (PGlite cannot see most of this:
 * it is PostgreSQL 16 with hand-written role stubs).
 *
 * Run with: npm run test:docker
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  anon,
  createDatabase,
  scalar,
  sql,
  superuser,
  user,
  id,
} from "./pgDocker";

let db: string;
beforeAll(() => {
  db = createDatabase("platform_t");
});

/** Non-trigger public functions anon may execute, each with the reason (Phase 2, 20261126110000). */
const ANON_CALLABLE_NON_TRIGGER: Record<string, string> = {
  auth_role: "evaluated by an RLS policy defined for PUBLIC",
  auth_role_in_shop: "same family as auth_role",
  auth_shop_id: "evaluated by an RLS policy defined for PUBLIC",
  auth_shop_ids: "same family as auth_role",
  is_shop_owner: "evaluated by an RLS policy defined for PUBLIC",
  is_shopmate_of_owner: "evaluated by an RLS policy defined for PUBLIC",
  log_security_event:
    "anonymous security logging (LoginForm logs before sign-in)",
  check_is_owner_by_email:
    "password-reset form still calls it before login (REVOKE is a deferred, separate migration)",
  level_sync_suspended: "reads a GUC; harmless helper",
  nairobi_month_start: "pure date helper",
};

const PURCHASING_RPCS = [
  "save_purchase",
  "receive_purchase",
  "record_supplier_payment",
  "set_purchase_status",
  "set_purchase_invoice",
  "update_purchase_invoice",
  "set_purchase_item_cost",
  "save_supplier",
  "delete_supplier",
  "get_supplier_summaries",
  "add_supplier_opening_balance",
  "void_supplier_opening_balance",
  "set_shop_purchasing_enabled",
  "record_received_purchase",
  "get_supplier_product_summary",
  "get_restock_context",
  "save_restock_workspace",
  "set_preferred_supplier",
];
const PURCHASING_TABLES = [
  "suppliers",
  "supplier_products",
  "purchase_orders",
  "po_items",
  "purchase_receipts",
  "purchase_receipt_items",
  "supplier_payments",
  "supplier_opening_balances",
];

describe("environment", () => {
  it("is PostgreSQL 17 from the pinned Supabase image, with the real Supabase roles", () => {
    expect(scalar(db, admin, "SHOW server_version")).toMatch(/^17\./);
    const roles = sql(
      db,
      superuser,
      "SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','authenticator','supabase_admin','postgres') ORDER BY 1",
    );
    expect(roles.rows.map((r) => r[0])).toEqual([
      "anon",
      "authenticated",
      "authenticator",
      "postgres",
      "service_role",
      "supabase_admin",
    ]);
  });
  it("Supabase default privileges are in place (the hazard the REVOKE migrations counter)", () => {
    expect(
      scalar(
        db,
        superuser,
        "SELECT count(*) FROM pg_default_acl WHERE defaclnamespace = 'public'::regnamespace",
      ),
    ).not.toBe("0");
  });
});

describe("catalog invariants of the full chain", () => {
  it("every public table has row level security enabled", () => {
    const r = sql(
      db,
      admin,
      "SELECT c.relname FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p') AND NOT c.relrowsecurity ORDER BY 1",
    );
    expect(r.rows).toEqual([]);
  });
  it("every public object is owned by postgres", () => {
    expect(
      scalar(
        db,
        admin,
        "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','S') AND pg_get_userbyid(relowner) <> 'postgres'",
      ),
    ).toBe("0");
    expect(
      scalar(
        db,
        admin,
        "SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND pg_get_userbyid(proowner) <> 'postgres'",
      ),
    ).toBe("0");
  });
  it("every SECURITY DEFINER function pins a search_path", () => {
    const r = sql(
      db,
      admin,
      `SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosecdef
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(proconfig,'{}')) c WHERE c LIKE 'search_path=%') ORDER BY 1`,
    );
    expect(r.rows).toEqual([]);
  });
  it("anon can execute no non-trigger public function outside the documented allowlist", () => {
    const r = sql(
      db,
      admin,
      `SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND prorettype <> 'trigger'::regtype AND has_function_privilege('anon', oid, 'EXECUTE') ORDER BY 1`,
    );
    const names = [...new Set(r.rows.map((x) => x[0]))];
    expect(names.filter((n) => !(n in ANON_CALLABLE_NON_TRIGGER))).toEqual([]);
    // and the allowlist is not stale: everything listed really is still anon-callable
    expect(
      Object.keys(ANON_CALLABLE_NON_TRIGGER).filter((n) => !names.includes(n)),
    ).toEqual([]);
  });
  it("the materialized view of daily revenue is unreadable by anon and authenticated", () => {
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('anon','public.mv_sales_daily','SELECT') OR has_table_privilege('authenticated','public.mv_sales_daily','SELECT')",
      ),
    ).toBe("f");
  });
});

describe("purchasing surface", () => {
  it("every purchasing RPC: authenticated yes, anon no", () => {
    for (const fn of PURCHASING_RPCS) {
      const r = sql(
        db,
        admin,
        `SELECT has_function_privilege('anon', p.oid,'EXECUTE'), has_function_privilege('authenticated', p.oid,'EXECUTE') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname='${fn}'`,
      );
      expect(r.rows, fn).toEqual([["f", "t"]]);
    }
  });
  it("purchasing tables are SELECT-only for authenticated and invisible to anon", () => {
    for (const t of PURCHASING_TABLES) {
      const priv = sql(
        db,
        admin,
        `SELECT string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid='public.${t}'::regclass AND a.grantee = 'authenticated'::regrole`,
      );
      expect(priv.value, t).toBe("SELECT");
      const anonPriv = sql(
        db,
        admin,
        `SELECT count(*) FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid='public.${t}'::regclass AND a.grantee = 'anon'::regrole`,
      );
      expect(anonPriv.value, t).toBe("0");
    }
  });
  it("anon cannot call a purchasing RPC (privilege check, not the function body)", () => {
    const r = sql(
      db,
      anon,
      "SELECT public.save_purchase('{}'::jsonb,'[]'::jsonb)",
    );
    expect(r.error?.code).toBe("42501");
  });
  it("a signed-in user without a shop sees no suppliers", () => {
    sql(
      db,
      admin,
      `INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${id(1)}','lone@t.test','{}')`,
    );
    expect(
      sql(db, user(id(1)), "SELECT count(*) FROM public.suppliers").value,
    ).toBe("0");
  });
});
