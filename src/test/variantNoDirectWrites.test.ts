// @vitest-environment node
/**
 * Regression guard for 20261123120000: authenticated can no longer INSERT,
 * UPDATE or DELETE public.product_variants, so NO client code may write it
 * through PostgREST. Every variant write goes through an RPC
 * (create_product_variants, update_product_variant, delete_product_variant).
 *
 * The scan follows the call chain across lines (the previous single-line search
 * is what missed `.from("product_variants")` + newline + `.update(...)`).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "test" || name === "node_modules") continue; // tests may mention the table
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const FROM_VARIANTS = /\.from\(\s*["'`]product_variants["'`]\s*\)/g;
const WRITE_VERB = /\.\s*(insert|update|upsert|delete)\s*\(/;

describe("no client code writes product_variants directly", () => {
  const files = walk(SRC);

  it("scans a meaningful set of files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("no .from('product_variants') call chain contains insert / update / upsert / delete", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(FROM_VARIANTS)) {
        // the rest of this statement: up to the next semicolon or 400 characters
        const rest = text.slice(m.index! + m[0].length);
        const stmt = rest.slice(
          0,
          Math.min(rest.indexOf(";") === -1 ? 400 : rest.indexOf(";"), 400),
        );
        if (WRITE_VERB.test(stmt)) {
          const line = text.slice(0, m.index!).split("\n").length;
          offenders.push(`${relative(SRC, file)}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the scanner itself would catch a multi-line write (self-check)", () => {
    const sample =
      'await supabase\n  .from("product_variants")\n  .update(x)\n  .eq("id", id);';
    const m = [...sample.matchAll(FROM_VARIANTS)][0];
    const rest = sample.slice(m.index! + m[0].length);
    expect(WRITE_VERB.test(rest.slice(0, rest.indexOf(";")))).toBe(true);
  });

  it("useVariants.ts reaches the table only through the three RPCs (and plain reads)", () => {
    const text = readFileSync(join(SRC, "hooks/useVariants.ts"), "utf8");
    for (const rpc of [
      "create_product_variants",
      "update_product_variant",
      "delete_product_variant",
    ]) {
      expect(text).toContain(`"${rpc}"`);
    }
    expect(text).not.toMatch(/\.insert\(\s*rows/);
  });

  it("no variant write is hidden behind a stored query builder (const t = from('product_variants'); t.update(...))", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (/=\s*[\w.]*\.from\(\s*["'`]product_variants["'`]\s*\)\s*;/.test(text))
        offenders.push(relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });
});
