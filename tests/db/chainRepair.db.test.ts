/**
 * Migration-chain repair: 20261028181500_hard_delete_products_and_low_stock_fix.sql
 *
 * That file declared void_sale's attributes twice ("RETURNS void LANGUAGE plpgsql
 * SECURITY DEFINER SET search_path = public AS $$ ... $$ LANGUAGE plpgsql SECURITY
 * DEFINER;"), which PostgreSQL rejects ("conflicting or redundant options"), so a
 * fresh `supabase db reset` stopped there. History: commit dd04521 (29 Oct, the
 * version production applied) had a single LANGUAGE; commit 0ad3973 (2 Nov)
 * edited the already-applied file, adding the header attributes and the
 * duplicate. The trailer is now a bare "$$;".
 *
 * Proves:
 *   1. the whole chain applies with the repository files VERBATIM (the only
 *      in-memory patch left is CONCURRENTLY, a PGlite transaction artefact);
 *   2. no migration in the repository declares LANGUAGE twice for one function
 *      (so the defect cannot come back unnoticed);
 *   3. the consequences of the edit are nil for the final schema: void_sale,
 *      manage_product and bulk_delete_products are redefined by later migrations;
 *      the three functions still defined by this file (get_low_stock_products,
 *      trigger_check_stock_levels, prevent_inventory_movement_mutation) are
 *      byte-identical to what production applied (the post-application edit
 *      touched only void_sale and manage_product).
 *
 * Runs on PGlite; production was not queried.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "./harness";
import { PATCHES, chainFiles, chainSql, fullChainDb } from "./fullChain";

const FILE = "20261028181500_hard_delete_products_and_low_stock_fix.sql";

describe("fresh install", () => {
  it("applies every migration; only the CONCURRENTLY patch remains and the repaired file is used verbatim", async () => {
    expect(PATCHES.map((p) => p.file)).toEqual([
      "20261120000100_phase_a_concurrent_indexes.sql",
    ]);
    const raw = readFileSync(resolve(MIGRATIONS_DIR, FILE), "utf8")
      .replace(/^﻿/, "")
      .replace(/\r\n/g, "\n");
    expect(chainSql(FILE)).toBe(raw);
    const db = await fullChainDb();
    try {
      const n = await db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = 'public'::regnamespace`,
      );
      expect(n.n).toBeGreaterThan(80);
    } finally {
      await db.close();
    }
  });

  it("the repaired file records why (REPAIR NOTE) and keeps the header attributes of void_sale", () => {
    const s = readFileSync(resolve(MIGRATIONS_DIR, FILE), "utf8");
    expect(s).toMatch(/REPAIR NOTE \(20261126\)/);
    expect(s).toMatch(
      /RETURNS void\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = public\s+AS \$\$/,
    );
  });
});

describe("lint: no function is declared with LANGUAGE twice in any migration", () => {
  it("scans every CREATE FUNCTION in supabase/migrations", () => {
    const bad: string[] = [];
    const re =
      /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([\w.]+)([\s\S]*?)\bAS\s+(\$[A-Za-z_]*\$)([\s\S]*?)\3([^;]*);/gi;
    for (const f of readdirSync(MIGRATIONS_DIR)
      .filter((x) => x.endsWith(".sql"))
      .sort()) {
      const sql = readFileSync(resolve(MIGRATIONS_DIR, f), "utf8");
      for (const m of sql.matchAll(re)) {
        const attrs = `${m[2]} ${m[5]}`;
        const languages = attrs.match(/\bLANGUAGE\s+\w+/gi) ?? [];
        const defs = attrs.match(/\bSECURITY\s+(?:DEFINER|INVOKER)\b/gi) ?? [];
        if (languages.length > 1 || defs.length > 1)
          bad.push(
            `${f}: ${m[1]} (LANGUAGE x${languages.length}, SECURITY x${defs.length})`,
          );
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("consequences of the repair for the final schema", () => {
  it("functions redefined later are unaffected; the three still defined by the file are unchanged by the edit", async () => {
    const through = await fullChainDb({ through: FILE });
    const full = await fullChainDb();
    try {
      const body = async (db: typeof full, name: string) =>
        (
          await db.query<{ h: string }>(
            `SELECT md5(replace(prosrc, E'\\r', '')) AS h FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = '${name}'`,
          )
        ).map((r) => r.h);
      for (const name of [
        "void_sale",
        "manage_product",
        "bulk_delete_products",
      ]) {
        expect(
          await body(full, name),
          `${name} is redefined by a later migration`,
        ).not.toEqual(await body(through, name));
      }
      for (const name of [
        "get_low_stock_products",
        "trigger_check_stock_levels",
        "prevent_inventory_movement_mutation",
      ]) {
        expect(
          await body(full, name),
          `${name} still comes from ${FILE}`,
        ).toEqual(await body(through, name));
      }
    } finally {
      await through.close();
      await full.close();
    }
  });

  it("the chain order puts later redefinitions after the repaired file", () => {
    const files = chainFiles();
    const idx = files.indexOf(FILE);
    expect(idx).toBeGreaterThan(0);
    const later = files
      .slice(idx + 1)
      .filter((f) =>
        /FUNCTION\s+public\.void_sale/i.test(
          readFileSync(resolve(MIGRATIONS_DIR, f), "utf8"),
        ),
      );
    expect(later.length).toBeGreaterThan(0);
  });
});
