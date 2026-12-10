/**
 * Full migration chain on PGlite: EVERY file in supabase/migrations, from
 * 001_schema.sql to the latest, applied in filename order onto Supabase stubs
 * (tests/db/sql/supabase_stubs.sql). Unlike harness.ts (a hand-written baseline
 * for the room-aware POS feature), nothing here is modelled by hand except the
 * platform, so the FINAL definition and the FINAL grants of every function are
 * the ones the real chain produces.
 *
 * One repository file cannot be executed verbatim by this harness. It is
 * patched, in memory only, by a replacement that MUST match exactly the
 * expected number of times (otherwise this throws), so a patch can never
 * silently stop applying or hide a different change:
 *
 *   20261120000100_phase_a_concurrent_indexes.sql
 *     CREATE INDEX CONCURRENTLY cannot run inside the implicit transaction
 *     PGlite's exec() uses for a multi-statement string (the Supabase CLI runs
 *     statements one at a time, so the real chain is fine). Indexes only; no
 *     function or grant is involved. The patch drops the keyword.
 *
 * 20261028181500_hard_delete_products_and_low_stock_fix.sql used to need a patch
 * too (duplicate LANGUAGE clause on void_sale, which real PostgreSQL rejects).
 * The file itself is repaired now, so it is applied VERBATIM; see
 * docs/migration-chain-repair-20261028181500.md and chainRepair.db.test.ts.
 *
 * Limits (state them wherever this fixture is used): PGlite is PostgreSQL 16 in
 * WASM with stubbed Supabase roles, auth schema and default privileges. It does
 * not reproduce the real project's actual ACLs, ownership, extensions, pg_cron,
 * pg_net, Realtime, Storage or PostgREST. It proves what the migration SQL does
 * on a database built only from this repository.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { MIGRATIONS_DIR, TestDb } from "./harness";

const STUBS = resolve(__dirname, "sql/supabase_stubs.sql");

export interface Patch {
  /** File name prefix the patch applies to. */
  file: string;
  why: string;
  apply: (sql: string) => { sql: string; matches: number };
}

const norm = (s: string) => s.replace(/^﻿/, "").replace(/\r\n/g, "\n");

export const PATCHES: Patch[] = [
  {
    file: "20261120000100_phase_a_concurrent_indexes.sql",
    why: "CREATE INDEX CONCURRENTLY cannot run inside PGlite exec()'s transaction",
    apply(sql) {
      // Statement lines only: the file's header comment also mentions the phrase.
      const re = /^(\s*CREATE (?:UNIQUE )?INDEX) CONCURRENTLY /gm;
      const matches = (sql.match(re) ?? []).length;
      return { sql: sql.replace(re, "$1 "), matches };
    },
  },
];

/** How many statements each patch must rewrite. */
const EXPECTED_MATCHES: Record<string, number> = {
  "20261120000100_phase_a_concurrent_indexes.sql": 20,
};

export interface FullChainOptions {
  /** Apply only migrations whose file name sorts strictly before this one. */
  before?: string;
  /** Apply only migrations up to and including this one. */
  through?: string;
}

export function chainFiles(opts: FullChainOptions = {}): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => (opts.before ? f < opts.before : true))
    .filter((f) => (opts.through ? f <= opts.through : true))
    .sort();
}

export function chainSql(file: string): string {
  let sql = norm(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"));
  for (const p of PATCHES) {
    if (p.file !== file) continue;
    const r = p.apply(sql);
    if (r.matches !== EXPECTED_MATCHES[p.file]) {
      throw new Error(
        `fullChain patch for ${file} (${p.why}) matched ${r.matches} time(s), expected ${EXPECTED_MATCHES[p.file]}`,
      );
    }
    sql = r.sql;
  }
  return sql;
}

/**
 * A fresh database with the whole chain applied. Throws on the first migration
 * that fails, naming it, so a broken chain is never silently partial.
 */
export async function fullChainDb(
  opts: FullChainOptions = {},
): Promise<TestDb> {
  const db = await TestDb.createEmpty();
  await db.exec(readFileSync(STUBS, "utf8"));
  for (const file of chainFiles(opts)) {
    try {
      await db.exec(chainSql(file));
    } catch (e) {
      await db.close();
      throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
    }
  }
  return db;
}
