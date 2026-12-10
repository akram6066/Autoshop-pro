/**
 * Static regression guards for the customer-returns / room-aware migrations.
 *
 * CI has no PostgreSQL, so these tests pin the SQL *text* of each fix from the
 * pre-staging review. They do not replace executing the migration; behaviour
 * was verified separately against a real PostgreSQL 16 instance (see the
 * pre-staging report). If you intentionally change one of these properties,
 * update the test together with a note explaining why.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MIGRATIONS = resolve(__dirname, "../../supabase/migrations");
const RETURNS_FILE = "20261107140000_customer_returns_and_delete_customer.sql";
const ROOM_FILE =
  "20261107190000_room_aware_pos_sales_and_transfer_hardening.sql";
const CAP_FILE = "20261107200000_cap_customer_returns.sql";

/** Remove `-- ...` comments so assertions only see executable SQL. */
function stripComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

const returnsSql = stripComments(
  readFileSync(resolve(MIGRATIONS, RETURNS_FILE), "utf8"),
);
const roomSql = stripComments(
  readFileSync(resolve(MIGRATIONS, ROOM_FILE), "utf8"),
);
const capSql = stripComments(
  readFileSync(resolve(MIGRATIONS, CAP_FILE), "utf8"),
);

/** Body of a CREATE [OR REPLACE] FUNCTION public.<name>(...) ... $$ ... $$; */
function functionDef(sql: string, name: string): string {
  const start = sql.search(
    new RegExp(
      `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${name}\\s*\\(`,
      "i",
    ),
  );
  expect(start, `function ${name} not found`).toBeGreaterThanOrEqual(0);
  const open = sql.indexOf("$$", start);
  const close = sql.indexOf("$$", open + 2);
  return sql.slice(start, close + 2);
}

function indexOfOrFail(
  haystack: string,
  needle: RegExp,
  label: string,
): number {
  const i = haystack.search(needle);
  expect(i, `${label} not found`).toBeGreaterThanOrEqual(0);
  return i;
}

function allFunctionHeaders(
  sql: string,
): Array<{ name: string; header: string }> {
  const out: Array<{ name: string; header: string }> = [];
  const re = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.(\w+)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    const bodyStart = sql.indexOf("$$", m.index);
    out.push({ name: m[1], header: sql.slice(m.index, bodyStart) });
  }
  return out;
}

const processReturn = functionDef(returnsSql, "process_customer_return");

// ─── Defect 1: stock restored exactly once ────────────────────────────────────

describe("defect 1: process_customer_return restores stock exactly once", () => {
  it("suspends the totals->levels triggers before updating product/variant totals", () => {
    const skipOn = indexOfOrFail(
      processReturn,
      /set_config\(\s*'app\.skip_level_sync'\s*,\s*'on'/i,
      "skip_level_sync on",
    );
    const variantUpdate = indexOfOrFail(
      processReturn,
      /UPDATE\s+public\.product_variants/i,
      "variant update",
    );
    const productUpdate = indexOfOrFail(
      processReturn,
      /UPDATE\s+public\.products/i,
      "product update",
    );
    expect(skipOn).toBeLessThan(variantUpdate);
    expect(skipOn).toBeLessThan(productUpdate);
  });

  it("re-enables level sync after the explicit room adjustment", () => {
    const adjust = indexOfOrFail(
      processReturn,
      /public\.adjust_inventory_level\(/i,
      "adjust_inventory_level",
    );
    const after = processReturn.slice(adjust);
    expect(after).toMatch(/set_config\(\s*'app\.skip_level_sync'\s*,\s*'off'/i);
  });

  it("claims the return row (ON CONFLICT DO NOTHING) before touching any stock", () => {
    const claim = indexOfOrFail(
      processReturn,
      /INSERT\s+INTO\s+public\.customer_returns[\s\S]*?ON\s+CONFLICT\s+DO\s+NOTHING\s+RETURNING\s+id\s+INTO\s+v_claimed_id/i,
      "claim insert",
    );
    const firstStockWrite = Math.min(
      indexOfOrFail(
        processReturn,
        /UPDATE\s+public\.product_variants/i,
        "variant update",
      ),
      indexOfOrFail(
        processReturn,
        /UPDATE\s+public\.products/i,
        "product update",
      ),
      indexOfOrFail(
        processReturn,
        /public\.adjust_inventory_level\(/i,
        "level adjust",
      ),
      indexOfOrFail(
        processReturn,
        /INSERT\s+INTO\s+public\.stock_movements/i,
        "stock movement",
      ),
    );
    expect(claim).toBeLessThan(firstStockWrite);
    // a lost claim must exit before any stock change
    const claimBlock = processReturn.slice(claim, firstStockWrite);
    expect(claimBlock).toMatch(
      /IF\s+v_claimed_id\s+IS\s+NULL\s+THEN[\s\S]*RETURN/i,
    );
  });

  it("inserts customer_returns exactly once (the claim) and returns the original id on idempotency-key replay", () => {
    expect(
      processReturn.match(/INSERT\s+INTO\s+public\.customer_returns/gi),
    ).toHaveLength(1);
    expect(processReturn).toMatch(
      /idempotency_key\s*=\s*v_idempotency_key[\s\S]{0,80}LIMIT 1;\s*IF FOUND THEN\s*RETURN v_existing_id;/i,
    );
  });
});

// ─── Defect 2: hard delete of returned products ───────────────────────────────

describe("defect 2: returns never block product hard delete", () => {
  it("declares customer_returns.product_id nullable with ON DELETE SET NULL", () => {
    const line = returnsSql.match(/^\s*product_id\s+uuid[^\n]*$/im)?.[0] ?? "";
    expect(line).toMatch(
      /REFERENCES\s+public\.products\(id\)\s+ON\s+DELETE\s+SET\s+NULL/i,
    );
    expect(line).not.toMatch(/NOT\s+NULL/i);
    expect(returnsSql).not.toMatch(/ON\s+DELETE\s+RESTRICT/i);
  });

  it("converges an already-created table without dropping data", () => {
    expect(returnsSql).toMatch(
      /ALTER\s+TABLE\s+public\.customer_returns\s+ALTER\s+COLUMN\s+product_id\s+DROP\s+NOT\s+NULL/i,
    );
    expect(returnsSql).toMatch(
      /ADD\s+CONSTRAINT\s+customer_returns_product_id_fkey\s+FOREIGN\s+KEY\s+\(product_id\)\s+REFERENCES\s+public\.products\(id\)\s+ON\s+DELETE\s+SET\s+NULL/i,
    );
    expect(returnsSql).not.toMatch(
      /DROP\s+TABLE|TRUNCATE|DELETE\s+FROM\s+public\.customer_returns/i,
    );
  });
});

// ─── Defect 3: no direct client writes ────────────────────────────────────────

describe("defect 3: clients cannot write customer_returns directly", () => {
  it("drops the FOR ALL policy and creates no write policies", () => {
    expect(returnsSql).toMatch(
      /DROP\s+POLICY\s+IF\s+EXISTS\s+"customer_returns_all"/i,
    );
    const policies = [
      ...returnsSql.matchAll(
        /CREATE\s+POLICY\s+"[^"]+"\s+ON\s+public\.customer_returns\s+FOR\s+(\w+)/gi,
      ),
    ];
    expect(policies.map((p) => p[1].toUpperCase())).toEqual(["SELECT"]);
  });

  it("revokes table writes from API roles and keeps SELECT for authenticated", () => {
    expect(returnsSql).toMatch(
      /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.customer_returns\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i,
    );
    expect(returnsSql).toMatch(
      /GRANT\s+SELECT\s+ON\s+TABLE\s+public\.customer_returns\s+TO\s+authenticated/i,
    );
    expect(returnsSql).not.toMatch(
      /GRANT\s+(ALL|INSERT|UPDATE|DELETE)[^;]*customer_returns/i,
    );
  });

  it("restricts EXECUTE on the RPCs to authenticated/service_role", () => {
    for (const sig of [
      "process_customer_return\\(jsonb\\)",
      "manage_customer\\(text, jsonb\\)",
    ]) {
      expect(returnsSql).toMatch(
        new RegExp(
          `REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+public\\.${sig}\\s+FROM\\s+PUBLIC,\\s*anon`,
          "i",
        ),
      );
      expect(returnsSql).toMatch(
        new RegExp(
          `GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.${sig}\\s+TO\\s+authenticated`,
          "i",
        ),
      );
    }
  });
});

// ─── Defect 4: tenant validation ──────────────────────────────────────────────

describe("defect 4: every referenced record is validated against the caller's shop", () => {
  it.each([
    [
      "shop membership",
      /FROM\s+public\.shop_members\s+WHERE\s+shop_id\s*=\s*v_shop_id\s+AND\s+user_id\s*=\s*v_user_id/i,
    ],
    [
      "product",
      /FROM\s+public\.products\s+WHERE\s+id\s*=\s*v_product_id\s+AND\s+shop_id\s*=\s*v_shop_id/i,
    ],
    [
      "variant belongs to product",
      /FROM\s+public\.product_variants\s+WHERE\s+id\s*=\s*v_variant_id\s+AND\s+product_id\s*=\s*v_product_id/i,
    ],
    [
      "room",
      /FROM\s+public\.rooms\s+WHERE\s+id\s*=\s*v_room_id\s+AND\s+shop_id\s*=\s*v_shop_id/i,
    ],
    [
      "customer",
      /FROM\s+public\.customers\s+WHERE\s+id\s*=\s*v_customer_id\s+AND\s+shop_id\s*=\s*v_shop_id/i,
    ],
    [
      "sale",
      /FROM\s+public\.sales\s+WHERE\s+id\s*=\s*v_sale_id\s+AND\s+shop_id\s*=\s*v_shop_id/i,
    ],
    [
      "sale item via its sale",
      /FROM\s+public\.sale_items\s+si\s+JOIN\s+public\.sales\s+s\s+ON\s+s\.id\s*=\s*si\.sale_id\s+WHERE\s+si\.id\s*=\s*v_sale_item_id\s+AND\s+s\.shop_id\s*=\s*v_shop_id/i,
    ],
  ])("checks %s", (_label, re) => {
    expect(processReturn).toMatch(re);
  });

  it("rejects a sale item that does not match the sale or the returned product/variant", () => {
    expect(processReturn).toMatch(/v_si_sale_id\s*<>\s*v_sale_id/i);
    expect(processReturn).toMatch(
      /v_si_product_id\s+IS\s+DISTINCT\s+FROM\s+v_product_id[\s\S]{0,40}v_si_variant_id\s+IS\s+DISTINCT\s+FROM\s+v_variant_id/i,
    );
  });

  it("runs all validation before the exactly-once claim (no partial writes on rejection)", () => {
    const claim = indexOfOrFail(
      processReturn,
      /INSERT\s+INTO\s+public\.customer_returns/i,
      "claim",
    );
    const lastCheck = processReturn.search(
      /Returned product does not match the sale item/i,
    );
    expect(lastCheck).toBeGreaterThan(0);
    expect(lastCheck).toBeLessThan(claim);
  });
});

// ─── Defect 5: SECURITY DEFINER search_path ───────────────────────────────────

describe("defect 5: SECURITY DEFINER functions pin search_path", () => {
  it.each([
    [RETURNS_FILE, returnsSql],
    [ROOM_FILE, roomSql],
    [CAP_FILE, capSql],
  ])("every SECURITY DEFINER function in %s sets search_path", (_file, sql) => {
    const fns = allFunctionHeaders(sql).filter((f) =>
      /SECURITY\s+DEFINER/i.test(f.header),
    );
    expect(fns.length).toBeGreaterThan(0);
    for (const f of fns) {
      expect(f.header, f.name).toMatch(/SET\s+search_path\s*=\s*public/i);
    }
  });

  it("puts pg_temp last for the customer RPCs", () => {
    for (const name of ["process_customer_return", "manage_customer"]) {
      expect(functionDef(returnsSql, name)).toMatch(
        /SET\s+search_path\s*=\s*public,\s*pg_temp/i,
      );
    }
  });
});

// ─── Transaction safety & ordering ────────────────────────────────────────────

describe("migration transaction safety and ordering", () => {
  it.each([
    [RETURNS_FILE, returnsSql],
    [ROOM_FILE, roomSql],
    [CAP_FILE, capSql],
  ])(
    "%s is a single BEGIN/COMMIT block with no transaction-incompatible statements",
    (_file, sql) => {
      const trimmed = sql.trim();
      expect(trimmed.match(/^BEGIN;/gim)).toHaveLength(1);
      expect(trimmed.match(/^COMMIT;/gim)).toHaveLength(1);
      expect(trimmed.endsWith("COMMIT;")).toBe(true);
      expect(trimmed.indexOf("BEGIN;")).toBeLessThan(
        trimmed.search(/CREATE|ALTER/i),
      );
      expect(sql).not.toMatch(
        /CONCURRENTLY|ALTER\s+TYPE[\s\S]{0,80}ADD\s+VALUE|\bVACUUM\b/i,
      );
    },
  );

  it("orders returns -> room-aware -> cap migrations", () => {
    expect(RETURNS_FILE < ROOM_FILE).toBe(true);
    expect(ROOM_FILE < CAP_FILE).toBe(true);
    // 140000 must not depend on objects that only 190000 creates
    expect(returnsSql).not.toMatch(
      /sale_items[\s\S]{0,40}room_id|si\.room_id/i,
    );
  });
});
