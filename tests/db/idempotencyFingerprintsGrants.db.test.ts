/**
 * 20261205100000_idempotency_payload_fingerprints.sql changes ONLY what it says (PGlite, PostgreSQL 16,
 * the REAL migration chain): one snapshot of the whole public schema's functions, tables, policies
 * and triggers just BEFORE the migration and one just AFTER, compared.
 *
 *   functions   every function other than the four redefined RPCs is byte-identical (definition
 *               hash, ACL, SECURITY DEFINER flag, search_path, owner); the four keep their ACL,
 *               SECURITY DEFINER flag, search_path, owner, argument list and return type; the only
 *               NEW functions are the nine internal helpers, executable by their owner only;
 *   tables      the only schema change is the four nullable payload_hash columns; table ACLs, RLS
 *               flags, policies and triggers are identical.
 *
 * The same absolute facts on PostgreSQL 17 with the Supabase roles are in
 * tests/docker/fingerprintSecurity.docker.test.ts. Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { TestDb } from "./harness";
import { chainSql, fullChainDb } from "./fullChain";

const NEW = "20261205100000_idempotency_payload_fingerprints.sql";
const RPCS = [
  "public.record_sale(jsonb,jsonb)",
  "public.record_customer_payment(jsonb)",
  "public.process_customer_return(jsonb)",
  "public.record_inventory_movement(jsonb)",
];
const HELPERS = [
  "public._idem_num(text)",
  "public._idem_int(text)",
  "public._idem_int8(text)",
  "public._idem_uuid(text,text)",
  "public._idem_hash(jsonb)",
  "public._sale_payload_hash(jsonb,jsonb)",
  "public._movement_payload_hash(jsonb)",
  "public._payment_payload_hash(jsonb)",
  "public._return_payload_hash(jsonb)",
];

interface Fn {
  sig: string;
  acl: string | null;
  definer: boolean;
  config: string | null;
  owner: string;
  def: string;
  ret: string;
  args: string;
  vol: string;
  strict: boolean;
}

async function functions(db: TestDb): Promise<Map<string, Fn>> {
  await db.asAdmin();
  const rows = await db.query<Fn>(`
    SELECT p.oid::regprocedure::text AS sig, p.proacl::text AS acl, p.prosecdef AS definer, p.proconfig::text AS config,
           p.proowner::regrole::text AS owner, md5(pg_get_functiondef(p.oid)) AS def, p.prorettype::regtype::text AS ret,
           pg_get_function_identity_arguments(p.oid) AS args, p.provolatile::text AS vol, p.proisstrict AS strict
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'`);
  // regprocedure omits the schema when it is on the search_path: always qualify
  const q = (sig: string) =>
    sig.startsWith("public.") ? sig : `public.${sig}`;
  return new Map(rows.map((r) => [q(r.sig), { ...r, sig: q(r.sig) }]));
}
async function relations(db: TestDb) {
  await db.asAdmin();
  return {
    tables:
      await db.query(`SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls
                              FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m') ORDER BY 1`),
    policies: await db.query(
      `SELECT tablename, policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2`,
    ),
    triggers: await db.query(
      `SELECT tgrelid::regclass::text AS t, tgname, md5(pg_get_triggerdef(oid)) AS d FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text LIKE 'public.%' ORDER BY 1, 2`,
    ),
    columns: await db.query<{
      t: string;
      c: string;
      type: string;
      nullable: string;
      def: string | null;
    }>(
      `SELECT table_name AS t, column_name AS c, data_type AS type, is_nullable AS nullable, column_default AS def
         FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
    ),
    colGrants:
      await db.query(`SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges
                                WHERE table_schema = 'public' AND grantee IN ('anon','authenticated','service_role') ORDER BY 1,2,3,4`),
  };
}

let db: TestDb;
let beforeFns: Map<string, Fn>, afterFns: Map<string, Fn>;
let beforeRel: Awaited<ReturnType<typeof relations>>,
  afterRel: Awaited<ReturnType<typeof relations>>;

beforeAll(async () => {
  db = await fullChainDb({ before: NEW });
  beforeFns = await functions(db);
  beforeRel = await relations(db);
  await db.asAdmin();
  await db.exec(chainSql(NEW));
  afterFns = await functions(db);
  afterRel = await relations(db);
}, 300_000);
afterAll(async () => db?.close());

describe("functions", () => {
  it("the four RPCs exist before and after", () => {
    for (const r of RPCS) {
      expect(beforeFns.has(r), `before: ${r}`).toBe(true);
      expect(afterFns.has(r), `after: ${r}`).toBe(true);
    }
  });

  it.each(RPCS)(
    "%s keeps its ACL, SECURITY DEFINER, search_path, owner, arguments, return type, volatility",
    (sig) => {
      const b = beforeFns.get(sig)!,
        a = afterFns.get(sig)!;
      expect({
        acl: a.acl,
        definer: a.definer,
        config: a.config,
        owner: a.owner,
        args: a.args,
        ret: a.ret,
        vol: a.vol,
        strict: a.strict,
      }).toEqual({
        acl: b.acl,
        definer: b.definer,
        config: b.config,
        owner: b.owner,
        args: b.args,
        ret: b.ret,
        vol: b.vol,
        strict: b.strict,
      });
      expect(a.definer).toBe(true);
      expect(a.config ?? "").toMatch(/search_path=/); // still pinned
      expect(a.def).not.toBe(b.def); // and the body DID change (this migration's whole point)
    },
  );

  it("every OTHER function is byte-identical: definition, ACL, SECURITY DEFINER, search_path, owner", () => {
    const changed: string[] = [];
    for (const [sig, b] of beforeFns) {
      if (RPCS.includes(sig)) continue;
      const a = afterFns.get(sig);
      if (!a) {
        changed.push(`${sig}: removed`);
        continue;
      }
      if (JSON.stringify(a) !== JSON.stringify(b))
        changed.push(`${sig}: changed`);
    }
    expect(changed).toEqual([]);
  });

  it("the only NEW functions are the nine internal helpers", () => {
    const added = [...afterFns.keys()].filter((s) => !beforeFns.has(s)).sort();
    expect(added).toEqual([...HELPERS].sort());
  });

  it.each(HELPERS)(
    "helper %s is executable by its owner only (not PUBLIC, anon, authenticated, service_role) and pins search_path",
    async (sig) => {
      const f = afterFns.get(sig)!;
      expect(f.definer).toBe(false);
      expect(f.config ?? "").toMatch(/search_path=/);
      await db.asAdmin();
      for (const role of ["anon", "authenticated", "service_role"]) {
        const exists = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '${role}'`,
        );
        if (exists[0].n === 0) continue; // a role the PGlite stub does not define
        const r = await db.one<{ p: boolean }>(
          `SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE') AS p`,
        );
        expect(r.p, `${role} on ${sig}`).toBe(false);
      }
      const pub = await db.one<{ p: boolean }>(
        `SELECT has_function_privilege('public', '${sig}'::regprocedure, 'EXECUTE') AS p`,
      );
      expect(pub.p).toBe(false);
      // the ACL names the owner and nobody else
      expect(f.acl ?? "").not.toMatch(
        /(^|[{,])=|anon=|authenticated=|service_role=/,
      );
    },
  );

  it("a client role cannot actually call a helper", async () => {
    for (const who of ["anon", "authenticated"] as const) {
      await (who === "anon"
        ? db.asUser(null)
        : db.asUser("00000000-0000-4000-8000-0000000000a1"));
      const err = await db.tryExec(`SELECT public._idem_hash('{}'::jsonb)`);
      expect(err ?? "", who).toMatch(/permission denied/i);
      await db.asAdmin();
    }
  });
});

describe("tables, policies, triggers, columns", () => {
  it("the only schema change is the four nullable payload_hash text columns", () => {
    const key = (r: { t: string; c: string }) => `${r.t}.${r.c}`;
    const before = new Map(beforeRel.columns.map((r) => [key(r), r]));
    const added = afterRel.columns.filter((r) => !before.has(key(r)));
    expect(added.map(key).sort()).toEqual([
      "customer_payments.payload_hash",
      "customer_returns.payload_hash",
      "inventory_movements.payload_hash",
      "sales.payload_hash",
    ]);
    for (const r of added)
      expect({ type: r.type, nullable: r.nullable, def: r.def }).toEqual({
        type: "text",
        nullable: "YES",
        def: null,
      });
    // nothing else about an existing column changed
    for (const r of afterRel.columns) {
      const b = before.get(key(r));
      if (b) expect(r, key(r)).toEqual(b);
    }
  });

  it("table ACLs, RLS flags, policies and triggers are identical", () => {
    expect(afterRel.tables).toEqual(beforeRel.tables);
    expect(afterRel.policies).toEqual(beforeRel.policies);
    expect(afterRel.triggers).toEqual(beforeRel.triggers);
  });

  it("no client role gained or lost a column privilege on an existing column; the new column adds none beyond what the table already granted", () => {
    const sig = (r: Record<string, unknown>) =>
      `${r.table_name}.${r.column_name}:${r.grantee}:${r.privilege_type}`;
    const before = new Set(beforeRel.colGrants.map(sig));
    const after = new Set(afterRel.colGrants.map(sig));
    const lost = [...before].filter((s) => !after.has(s));
    const gained = [...after].filter((s) => !before.has(s));
    expect(lost).toEqual([]);
    // only the new columns, and only the privileges the TABLE already grants (no new GRANT in the migration)
    for (const g of gained) expect(g).toMatch(/\.payload_hash:/);
  });

  it("the migration contains no GRANT, no ALTER ... OWNER and no policy change; it only REVOKEs on its own helpers", () => {
    const dir = resolve(__dirname, "../../supabase/migrations");
    const sql = readdirSync(dir).includes(NEW) ? chainSql(NEW) : "";
    const code = sql
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n");
    expect(code).not.toMatch(/\bGRANT\b/i);
    expect(code).not.toMatch(/\bOWNER\s+TO\b/i);
    expect(code).not.toMatch(/\b(CREATE|ALTER|DROP)\s+POLICY\b/i);
    expect(code).not.toMatch(/\bDROP\s+(FUNCTION|TABLE|COLUMN)\b/i);
    const revokes = code.match(/REVOKE[^;]*;/gi) ?? [];
    expect(revokes.length).toBe(HELPERS.length);
    for (const r of revokes)
      expect(r).toMatch(
        /public\._(idem_|sale_payload|movement_payload|payment_payload|return_payload)/,
      );
  });
});
