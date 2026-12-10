/**
 * shops.tax_rate is RETAINED: 20261031153000_remove_tax_rate_from_shops.sql is a
 * documented no-op (it used to drop the column).
 *
 * Why it matters: 16 production shops have tax_rate = 0.16 (16% VAT), set by hand,
 * and nothing else stores that setting. Dropping the column would delete it.
 *
 * Proves, on PGlite built only from this repository (production was not queried):
 *   1. applying the migration keeps the column and every existing value untouched;
 *   2. it is re-runnable and only changes the column comment;
 *   3. the whole chain still applies in order and the column survives to the latest
 *      schema (no later migration drops it);
 *   4. the file keeps its name/timestamp and contains no destructive statement.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "./harness";
import { chainSql, fullChainDb } from "./fullChain";

const FILE = "20261031153000_remove_tax_rate_from_shops.sql";

const colInfo = `
  SELECT data_type, numeric_precision::int AS p, numeric_scale::int AS s,
         is_nullable, column_default,
         col_description('public.shops'::regclass, a.attnum) AS comment
    FROM information_schema.columns c
    JOIN pg_attribute a ON a.attrelid = 'public.shops'::regclass AND a.attname = c.column_name
   WHERE c.table_schema = 'public' AND c.table_name = 'shops' AND c.column_name = 'tax_rate'`;

describe("migration file", () => {
  it("keeps its name and timestamp, and no migration was added or renamed to replace it", () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
    expect(files).toContain(FILE);
    expect(files.filter((f) => /tax_rate/i.test(f)).sort()).toEqual([
      "20260723120000_add_tax_rate_to_shops.sql",
      FILE,
    ]);
  });

  it("contains no destructive or data-changing statement, only the column comment", () => {
    const code = readFileSync(resolve(MIGRATIONS_DIR, FILE), "utf8").replace(
      /--.*$/gm,
      "",
    );
    // The comment text may say "drop"; only executable SQL is scanned (string literals blanked).
    const sql = code.replace(/'(?:[^']|'')*'/g, "''");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(
      /\b(UPDATE|DELETE|INSERT|TRUNCATE|CREATE\s+TABLE|ALTER\s+TABLE)\b/i,
    );
    const statements = sql
      .split(";")
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^COMMENT ON COLUMN public\.shops\.tax_rate IS ''$/i,
    );
  });

  it("documents the decision: 0.16 is 16% VAT, retained, and not used by the application", async () => {
    const raw = readFileSync(resolve(MIGRATIONS_DIR, FILE), "utf8");
    expect(raw).toMatch(/NO-OP BY DECISION/);
    expect(raw).toMatch(/RETAINED/);
    const db = await fullChainDb({ through: FILE });
    try {
      const c = await db.one<{ comment: string }>(colInfo);
      expect(c.comment).toMatch(/0\.16 means 16% VAT/);
      expect(c.comment).toMatch(/does not currently read or apply this field/);
    } finally {
      await db.close();
    }
  });
});

describe("existing data", () => {
  it("applying the migration leaves the column, its type and every value exactly as they were", async () => {
    const db = await fullChainDb({ before: FILE });
    try {
      await db.exec(`
        INSERT INTO public.shops (id, name, tax_rate) VALUES
          ('00000000-0000-4000-8000-0000000000a1', 'VAT shop', 0.16),
          ('00000000-0000-4000-8000-0000000000a2', 'No VAT shop', 0.00);`);
      const before = await db.one<{
        data_type: string;
        p: number;
        s: number;
        column_default: string;
      }>(colInfo);
      const rowsBefore = await db.query(
        `SELECT id, tax_rate::text AS tax_rate FROM public.shops ORDER BY id`,
      );

      await db.exec(chainSql(FILE));

      const after = await db.one<{
        data_type: string;
        p: number;
        s: number;
        column_default: string;
        comment: string;
      }>(colInfo);
      expect(after.data_type).toBe(before.data_type);
      expect([after.p, after.s]).toEqual([before.p, before.s]);
      expect(after.column_default).toBe(before.column_default);
      expect(
        await db.query(
          `SELECT id, tax_rate::text AS tax_rate FROM public.shops ORDER BY id`,
        ),
      ).toEqual(rowsBefore);
      expect(rowsBefore).toEqual([
        { id: "00000000-0000-4000-8000-0000000000a1", tax_rate: "0.16" },
        { id: "00000000-0000-4000-8000-0000000000a2", tax_rate: "0.00" },
      ]);
      expect(after.comment).toMatch(/0\.16 means 16% VAT/);
    } finally {
      await db.close();
    }
  });

  it("is re-runnable", async () => {
    const db = await fullChainDb({ through: FILE });
    try {
      await db.exec(chainSql(FILE));
      await db.exec(chainSql(FILE));
      expect(
        (
          await db.one<{ n: number }>(
            `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='shops' AND column_name='tax_rate'`,
          )
        ).n,
      ).toBe(1);
    } finally {
      await db.close();
    }
  });
});

describe("whole migration sequence", () => {
  it("applies in order and shops.tax_rate is still there, with a numeric(5,2) default of 0, in the latest schema", async () => {
    const db = await fullChainDb();
    try {
      const c = await db.one<{
        data_type: string;
        p: number;
        s: number;
        is_nullable: string;
        column_default: string;
        comment: string;
      }>(colInfo);
      expect(c.data_type).toBe("numeric");
      expect([c.p, c.s]).toEqual([5, 2]);
      expect(c.is_nullable).toBe("NO");
      expect(c.column_default).toMatch(/0\.00?/);
      expect(c.comment).toMatch(/0\.16 means 16% VAT/);
    } finally {
      await db.close();
    }
  });

  it("no migration other than the retired drop ever removes the column", () => {
    const offenders = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .filter((f) => {
        const sql = readFileSync(resolve(MIGRATIONS_DIR, f), "utf8").replace(
          /--.*$/gm,
          "",
        );
        return /DROP\s+COLUMN[^;]*\btax_rate\b/i.test(sql);
      });
    expect(offenders).toEqual([]);
  });
});
