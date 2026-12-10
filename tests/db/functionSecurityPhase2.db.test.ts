/**
 * Database security phase 2 (20261126110000_function_execute_and_search_path_hardening.sql)
 *
 * Runs on the FULL migration chain (tests/db/fullChain.ts), so the "before"
 * state is the final state the real chain produces, with Supabase's default
 * privileges modelled (every public function is granted to anon / authenticated
 * / service_role, which is why REVOKE ... FROM PUBLIC alone never removed anon).
 *
 * Proves:
 *   * the "before" state really had the holes (so no test is vacuous):
 *     anon could run prune_old_data / expire_trials / refresh_sales_summary /
 *     log_rate_limit_event, and a signed-in user with a NULL e-mail could accept
 *     any pending invite;
 *   * after: anon / authenticated / service_role / owner / staff / non-member /
 *     platform admin behave as designed, and an unauthorized call changes nothing;
 *   * exactly the intended 21 functions changed privileges, exactly 31 changed
 *     search_path, only accept_shop_invite changed body (and only by the marked
 *     blocks), and no function has an overload the migration could miss;
 *   * trigger / internal paths still work (signup, shop init, member audit);
 *   * the file is atomic, idempotent, and refuses to run (changing nothing) when
 *     a function it names is missing.
 *
 * Limit: PGlite stubs Supabase's roles, auth schema and default privileges. It
 * does not read the real project's ACLs, owners or extensions, and it is not
 * PostgREST. The read-only SQL in the audit report verifies the real project.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  ID,
  readMigration,
  withInjectedFailureBeforeCommit,
} from "./harness";
import { fullChainDb } from "./fullChain";

const MIGRATION =
  "20261126110000_function_execute_and_search_path_hardening.sql";

// ─── Fixture ids ──────────────────────────────────────────────────────────────
const OWNER = ID(9101);
const STAFF = ID(9102);
const OUTSIDER = ID(9103);
const NOMAIL = ID(9104); // signed in, auth.users.email IS NULL
const ADMIN = ID(9105); // platform admin, member of no shop
const INVITEE = ID(9106);
const NOMAIL_X = ID(9107); // throwaway NULL-e-mail user for the BEFORE exploit
const INV_EXPLOIT = ID(9124);
const SHOP = ID(9110);
const OTHER_SHOP = ID(9111);
const INV_NOMAIL = ID(9120); // pending invite for victim@example.test
const INV_OK = ID(9121); // pending invite for invitee@example.test
const INV_ANON = ID(9122);
const PROD = ID(9130);

type Role = "anon" | "authenticated" | "service_role";

let db: TestDb;

interface Fn {
  sig: string;
  name: string;
  definer: boolean;
  config: string[] | null;
  md5: string;
  src: string;
  owner: string;
  grantees: string[];
  anon: boolean;
  authenticated: boolean;
  service_role: boolean;
}

async function functions(): Promise<Record<string, Fn>> {
  await db.asAdmin();
  const rows = await db.query<Omit<Fn, "grantees"> & { grantees: string[] }>(
    `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig,
            p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
            md5(p.prosrc) AS md5, p.prosrc AS src, pg_get_userbyid(p.proowner) AS owner,
            COALESCE((SELECT array_agg(COALESCE(r.rolname, 'PUBLIC') ORDER BY COALESCE(r.rolname, 'PUBLIC'))
                        FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                        LEFT JOIN pg_roles r ON r.oid = a.grantee
                       WHERE a.privilege_type = 'EXECUTE'), ARRAY[]::text[]) AS grantees,
            has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
            has_function_privilege('service_role', p.oid, 'EXECUTE')  AS service_role
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace`,
  );
  return Object.fromEntries(rows.map((r) => [r.sig, r as Fn]));
}

/** Run one statement as (role, uid). Returns the first row or the error. */
async function as(
  role: Role,
  uid: string | null,
  sql: string,
  params: unknown[] = [],
): Promise<{ row?: Record<string, unknown>; error?: string }> {
  await db.asAdmin();
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [
    uid ?? "",
  ]);
  await db.exec(`SET ROLE ${role}`);
  try {
    const rows = await db.query<Record<string, unknown>>(sql, params);
    return { row: rows[0] };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

/**
 * Everything an unauthorized call must not change: row counts of the log /
 * invite / membership tables AND an md5 over the full content of the tables
 * whose rows UPDATE-only paths touch (switch_active_shop -> profiles,
 * manage_product UPDATE / ARCHIVE -> products, setup_owner_shop -> profiles +
 * shops, accept_shop_invite -> invites + members, expire_trials -> subscriptions
 * + shops).
 */
interface Counts {
  members: number;
  pending_invites: number;
  invites: number;
  audit_logs: number;
  admin_logs: number;
  shops: number;
  expired_subs: number;
  free_shops: number;
  products: number;
  fp_profiles: string;
  fp_members: string;
  fp_shops: string;
  fp_invites: string;
  fp_subscriptions: string;
  fp_products: string;
}

async function counts(): Promise<Counts> {
  const fp = (table: string) =>
    `(SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) FROM public.${table} t)`;
  return db.one<Counts>(
    `SELECT (SELECT count(*) FROM public.shop_members)::int  AS members,
            (SELECT count(*) FROM public.shop_invites WHERE status = 'pending')::int AS pending_invites,
            (SELECT count(*) FROM public.shop_invites)::int  AS invites,
            (SELECT count(*) FROM public.audit_logs)::int    AS audit_logs,
            (SELECT count(*) FROM public.admin_logs)::int    AS admin_logs,
            (SELECT count(*) FROM public.shops)::int         AS shops,
            (SELECT count(*) FROM public.subscriptions WHERE status = 'expired')::int AS expired_subs,
            (SELECT count(*) FROM public.shops WHERE plan = 'free')::int AS free_shops,
            (SELECT count(*) FROM public.products)::int      AS products,
            ${fp("profiles")}      AS fp_profiles,
            ${fp("shop_members")}  AS fp_members,
            ${fp("shops")}         AS fp_shops,
            ${fp("shop_invites")}  AS fp_invites,
            ${fp("subscriptions")} AS fp_subscriptions,
            ${fp("products")}      AS fp_products`,
  );
}

const SEED = `
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('${OWNER}',    'owner@example.test',    '{}'),
  ('${STAFF}',    'staff@example.test',    '{}'),
  ('${OUTSIDER}', 'outsider@example.test','{}'),
  ('${NOMAIL}',   NULL,                   '{}'),
  ('${ADMIN}',    'admin@example.test',   '{}'),
  ('${INVITEE}',  'invitee@example.test', '{}'),
  ('${NOMAIL_X}', NULL,                   '{}')
  ON CONFLICT DO NOTHING;
-- handle_new_user (trigger) creates the profiles rows.
INSERT INTO public.shops (id, name) VALUES ('${SHOP}', 'Shop A'), ('${OTHER_SHOP}', 'Shop B');
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('${SHOP}', '${OWNER}', 'owner'), ('${SHOP}', '${STAFF}', 'staff');
UPDATE public.shops SET plan = 'pro' WHERE id IN ('${SHOP}', '${OTHER_SHOP}');
`;

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await db.asAdmin();
  await db.exec(SEED);
  // is_admin is locked against client writes; this runs as the database owner.
  await db.exec(
    `UPDATE public.profiles SET is_admin = true WHERE id = '${ADMIN}'`,
  );
  expect(
    (
      await db.one<{ is_admin: boolean }>(
        `SELECT is_admin FROM public.profiles WHERE id = '${ADMIN}'`,
      )
    ).is_admin,
  ).toBe(true);
  await db.exec(`
    INSERT INTO public.shop_invites (id, shop_id, inviter_id, email, role, status, expires_at) VALUES
      ('${INV_NOMAIL}', '${SHOP}', '${OWNER}', 'victim@example.test',  'staff', 'pending', now() + interval '7 days'),
      ('${INV_OK}',     '${SHOP}', '${OWNER}', 'invitee@example.test', 'staff', 'pending', now() + interval '7 days'),
      ('${INV_EXPLOIT}', '${OTHER_SHOP}', '${OWNER}', 'victim2@example.test', 'staff', 'pending', now() + interval '7 days'),
      ('${INV_ANON}',   '${SHOP}', '${OWNER}', 'anon@example.test',    'staff', 'pending', now() + interval '7 days');
  `);
}, 120_000);

afterAll(async () => db?.close());

// ─── Before / after snapshots ─────────────────────────────────────────────────

let before: Record<string, Fn>;
let after: Record<string, Fn>;
const beforeBehaviour: Record<string, string | undefined> = {};

/** Intended changes. */
const SIGNED_IN_RPCS = [
  "accept_shop_invite(p_invite_id uuid)",
  "apply_stock_deltas(p_product_id uuid)",
  "bulk_delete_products(p_shop_id uuid, p_product_ids uuid[])",
  "create_additional_shop(p_name text, p_address text)",
  "create_shop_invite(p_shop_id uuid, p_email text, p_role user_role)",
  "get_low_stock_products(p_shop_id uuid)",
  "get_shop_team(p_shop_id uuid)",
  "log_audit_event(p_shop_id uuid, p_event_type text, p_entity_type text, p_entity_id uuid, p_payload jsonb, p_severity text)",
  "manage_product(p_op text, p_product jsonb)",
  "owner_delete_shop(p_shop_id uuid)",
  "refresh_sales_summary()",
  "reject_shop_invite(p_invite_id uuid)",
  "setup_owner_shop(p_user_id uuid, p_shop_name text, p_shop_address text, p_full_name text)",
  "switch_active_shop(p_shop_id uuid)",
  "void_sale(p_sale_id uuid, p_shop_id uuid)",
];
const REPORT_RPCS = [
  "get_product_analytics",
  "get_product_size_analytics",
  "get_sales_summary",
];
const SERVICE_ONLY = [
  "prune_old_data()",
  "expire_trials()",
  "log_rate_limit_event(p_user_id uuid, p_path text, p_ip text)",
];

const reportSigs = (fns: Record<string, Fn>) =>
  Object.keys(fns).filter((s) => REPORT_RPCS.includes(fns[s].name));

/** Functions that must keep exactly the privileges they have today, and why. */
const UNCHANGED_GRANTS: Record<string, string> = {
  "check_is_owner_by_email(p_email text)":
    "committed password-reset form calls it before login: anon must keep EXECUTE until that frontend is replaced",
  "log_security_event(p_event_type text, p_payload jsonb, p_severity text)":
    "anonymous security logging is its purpose (LoginForm logs before sign-in)",
  "auth_role()": "evaluated by an RLS policy defined for PUBLIC",
  "auth_shop_id()": "evaluated by an RLS policy defined for PUBLIC",
  "is_shop_owner(p_shop_id uuid)":
    "evaluated by an RLS policy defined for PUBLIC",
  "is_shopmate_of_owner(p_owner_id uuid)":
    "evaluated by an RLS policy defined for PUBLIC",
};

beforeAll(async () => {
  before = await functions();

  // Exploit the holes against the BEFORE database (each attempt is its own
  // transaction; rows it must not change are checked right after).
  await db.exec(`
    INSERT INTO public.audit_logs (event_type, entity_type, entity_id, created_at)
      VALUES ('old', 'x', '${ID(1)}', now() - interval '2 years');
  `);
  const old = (await counts()).audit_logs;
  const prune = await as("anon", null, "SELECT public.prune_old_data() AS r");
  beforeBehaviour.pruneAnon = prune.error;
  beforeBehaviour.pruneDeleted = String(old - (await counts()).audit_logs);

  const rl = await as(
    "anon",
    null,
    "SELECT public.log_rate_limit_event($1, '/api/x', '1.2.3.4') AS r",
    [OWNER],
  );
  beforeBehaviour.rateLimitAnon = rl.error;

  const rf = await as(
    "anon",
    null,
    "SELECT public.refresh_sales_summary() AS r",
  );
  beforeBehaviour.refreshAnon = rf.error;

  // Signed in, auth.users.email IS NULL, holds a pending invite id sent to someone else.
  // Uses its own throwaway user and invite so the after-state scenarios are untouched.
  const members0 = (await counts()).members;
  const join = await as(
    "authenticated",
    NOMAIL_X,
    "SELECT public.accept_shop_invite($1) AS r",
    [INV_EXPLOIT],
  );
  beforeBehaviour.nomailJoinError = join.error;
  beforeBehaviour.nomailJoined = String((await counts()).members - members0);

  // Apply the migration under test exactly as shipped.
  await db.exec(readMigration(MIGRATION).sql);
  after = await functions();
}, 120_000);

describe("before the migration (the findings are real, not vacuous)", () => {
  it("anon held EXECUTE on the functions the migration locks down", () => {
    for (const sig of [
      ...SIGNED_IN_RPCS,
      ...SERVICE_ONLY,
      ...reportSigs(before),
    ]) {
      const key = Object.keys(before).find(
        (k) => k === sig || k.startsWith(sig.split("(")[0] + "("),
      );
      expect(key, sig).toBeDefined();
      expect(before[key!].anon, `anon EXECUTE on ${key}`).toBe(true);
    }
  });

  it("an anonymous caller could run prune_old_data and delete rows", () => {
    expect(beforeBehaviour.pruneAnon).toBeUndefined();
    expect(Number(beforeBehaviour.pruneDeleted)).toBeGreaterThanOrEqual(1);
  });

  it("an anonymous caller could write a forged admin_logs row and refresh the matview", () => {
    expect(beforeBehaviour.rateLimitAnon).toBeUndefined();
    expect(beforeBehaviour.refreshAnon).toBeUndefined();
  });

  it("a signed-in user with a NULL e-mail could join a shop through someone else's invite", () => {
    expect(beforeBehaviour.nomailJoinError).toBeUndefined();
    expect(beforeBehaviour.nomailJoined).toBe("1");
  });

  it("31 SECURITY DEFINER functions had no search_path", () => {
    const none = Object.values(before).filter(
      (f) => f.definer && !f.config?.some((c) => c.startsWith("search_path=")),
    );
    expect(none.length).toBe(31);
  });
});

// ─── Privileges ───────────────────────────────────────────────────────────────

describe("privileges after the migration", () => {
  it("signed-in application RPCs: authenticated + service_role only (no PUBLIC, no anon)", () => {
    const sigs = [...SIGNED_IN_RPCS, ...reportSigs(after).map((s) => s)];
    for (const sig of sigs) {
      const key = Object.keys(after).find((k) => k === sig) ?? sig;
      const f = after[key];
      expect(f, key).toBeDefined();
      expect(f.grantees, key).not.toContain("PUBLIC");
      expect(f.anon, `anon ${key}`).toBe(false);
      expect(f.authenticated, `authenticated ${key}`).toBe(true);
      expect(f.service_role, `service_role ${key}`).toBe(true);
    }
  });

  it("job / internal functions: service_role only", () => {
    for (const sig of SERVICE_ONLY) {
      const f = after[sig];
      expect(f, sig).toBeDefined();
      expect(f.grantees, sig).not.toContain("PUBLIC");
      expect(f.anon, `anon ${sig}`).toBe(false);
      expect(f.authenticated, `authenticated ${sig}`).toBe(false);
      expect(f.service_role, `service_role ${sig}`).toBe(true);
    }
  });

  it("the function owner keeps EXECUTE on the jobs pg_cron runs (cron runs as the scheduling role, not as anon / authenticated)", () => {
    for (const sig of ["prune_old_data()", "expire_trials()"]) {
      expect(after[sig].grantees, sig).toContain(after[sig].owner);
    }
  });

  it("exactly the intended functions changed privileges; every other function is identical", () => {
    const intended = new Set([
      ...SIGNED_IN_RPCS,
      ...SERVICE_ONLY,
      ...reportSigs(after),
    ]);
    expect(intended.size).toBe(21);
    const changed = Object.keys(before).filter((sig) => {
      const b = before[sig];
      const a = after[sig];
      return (
        !a ||
        b.anon !== a.anon ||
        b.authenticated !== a.authenticated ||
        b.service_role !== a.service_role ||
        b.grantees.includes("PUBLIC") !== a.grantees.includes("PUBLIC")
      );
    });
    expect(new Set(changed)).toEqual(intended);
  });

  it("functions that deliberately keep their grants still have them", () => {
    for (const sig of Object.keys(UNCHANGED_GRANTS)) {
      expect(after[sig], sig).toBeDefined();
      expect(after[sig].grantees, sig).toEqual(before[sig].grantees);
    }
    expect(after["check_is_owner_by_email(p_email text)"].anon).toBe(true);
    expect(
      after[
        "log_security_event(p_event_type text, p_payload jsonb, p_severity text)"
      ].anon,
    ).toBe(true);
  });

  it("function owners are unchanged", () => {
    for (const sig of Object.keys(before))
      expect(after[sig].owner, sig).toBe(before[sig].owner);
  });
});

// ─── search_path ──────────────────────────────────────────────────────────────

describe("search_path of SECURITY DEFINER functions", () => {
  const hasPath = (f: Fn) =>
    f.config?.some((c) => c.startsWith("search_path=")) ?? false;

  it("every SECURITY DEFINER function now has an explicit search_path", () => {
    const missing = Object.values(after)
      .filter((f) => f.definer && !hasPath(f))
      .map((f) => f.sig);
    expect(missing).toEqual([]);
  });

  it("the 31 that had none now have exactly 'public, pg_temp' (pg_temp last)", () => {
    const pinned = Object.keys(before).filter(
      (s) => before[s].definer && !hasPath(before[s]),
    );
    expect(pinned.length).toBe(31);
    for (const sig of pinned)
      expect(after[sig].config, sig).toEqual(["search_path=public, pg_temp"]);
  });

  const ANALYTICS = ["get_product_analytics", "get_product_size_analytics"];

  it("the two analytics functions that name tables unqualified: 'public' -> 'public, pg_temp'", () => {
    const sigs = Object.keys(before).filter((s) =>
      ANALYTICS.includes(before[s].name),
    );
    expect(sigs.length).toBe(2);
    for (const sig of sigs) {
      expect(before[sig].config, sig).toEqual(["search_path=public"]);
      expect(after[sig].config, sig).toEqual(["search_path=public, pg_temp"]);
    }
  });

  it("any other existing search_path is never overwritten", () => {
    for (const sig of Object.keys(before)) {
      if (hasPath(before[sig]) && !ANALYTICS.includes(before[sig].name)) {
        expect(after[sig].config, sig).toEqual(before[sig].config);
      }
    }
  });

  it("no function body calls an extension-schema function that a narrow path would hide", () => {
    const re =
      /\b(uuid_generate_v\d|crypt|gen_salt|digest|hmac|similarity|unaccent|pgp_[a-z_]+|extensions\.)/;
    for (const f of Object.values(after))
      if (f.definer) expect(re.test(f.src), f.sig).toBe(false);
  });
});

// ─── Bodies, signatures, overloads ────────────────────────────────────────────

describe("signatures, bodies and overloads", () => {
  it("no function was added or removed (signatures identical)", () => {
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  });

  it("every function the migration touches has exactly one definition (no overload to miss)", () => {
    const touched = new Set([
      ...SIGNED_IN_RPCS,
      ...SERVICE_ONLY,
      ...reportSigs(after),
      ...Object.keys(UNCHANGED_GRANTS),
    ]);
    const names = new Set([...touched].map((s) => s.split("(")[0]));
    for (const n of names) {
      const defs = Object.values(after).filter((f) => f.name === n);
      expect(defs.length, `${n} overloads`).toBe(1);
    }
  });

  it("only accept_shop_invite changed body", () => {
    const changed = Object.keys(before).filter(
      (s) => before[s].md5 !== after[s].md5,
    );
    expect(changed).toEqual(["accept_shop_invite(p_invite_id uuid)"]);
  });

  it("accept_shop_invite = the previous body plus the two marked edits, nothing else", () => {
    const prev = before["accept_shop_invite(p_invite_id uuid)"].src
      .replace(/\r\n/g, "\n")
      .trim();
    const next = after["accept_shop_invite(p_invite_id uuid)"].src.replace(
      /\r\n/g,
      "\n",
    );
    const stripped = next
      .replace(
        /\n  -- \[invite-auth:begin\][\s\S]*?-- \[invite-auth:end\]\n/,
        "",
      )
      .replace(
        /  -- \[invite-email:begin\][\s\S]*?IF v_invite\.email IS DISTINCT FROM \(SELECT email FROM auth\.users WHERE id = auth\.uid\(\)\) THEN\n  -- \[invite-email:end\]\n/,
        "  IF v_invite.email != (SELECT email FROM auth.users WHERE id = auth.uid()) THEN\n",
      )
      .trim();
    // 057 declared "-- Enforce expiry" style comments identically; compare ignoring blank-line runs.
    const squash = (s: string) =>
      s.replace(/\n\s*\n/g, "\n").replace(/[ \t]+$/gm, "");
    expect(squash(stripped)).toBe(squash(prev));
    expect(after["accept_shop_invite(p_invite_id uuid)"].definer).toBe(true);
  });
});

// ─── Behaviour: anonymous ─────────────────────────────────────────────────────

describe("anonymous callers", () => {
  const ANON_CALLS: Array<[string, string, unknown[]]> = [
    [
      "accept_shop_invite",
      "SELECT public.accept_shop_invite($1) AS r",
      [INV_ANON],
    ],
    [
      "reject_shop_invite",
      "SELECT public.reject_shop_invite($1) AS r",
      [INV_ANON],
    ],
    [
      "create_shop_invite",
      "SELECT public.create_shop_invite($1, 'x@example.test', 'staff') AS r",
      [SHOP],
    ],
    [
      "setup_owner_shop",
      "SELECT public.setup_owner_shop($1, 'S', 'A', 'N') AS r",
      [OUTSIDER],
    ],
    [
      "bulk_delete_products",
      "SELECT public.bulk_delete_products($1, ARRAY[$2]::uuid[]) AS r",
      [SHOP, PROD],
    ],
    [
      "manage_product",
      "SELECT public.manage_product('DELETE', $1::jsonb) AS r",
      [JSON.stringify({ id: PROD, shop_id: SHOP })],
    ],
    ["switch_active_shop", "SELECT public.switch_active_shop($1) AS r", [SHOP]],
    ["get_shop_team", "SELECT * FROM public.get_shop_team($1)", [SHOP]],
    [
      "get_low_stock_products",
      "SELECT * FROM public.get_low_stock_products($1)",
      [SHOP],
    ],
    ["owner_delete_shop", "SELECT public.owner_delete_shop($1) AS r", [SHOP]],
    [
      "create_additional_shop",
      "SELECT * FROM public.create_additional_shop('x', 'y')",
      [],
    ],
    [
      "log_audit_event",
      "SELECT public.log_audit_event($1, 'e', 't', $2, '{}'::jsonb, 'info') AS r",
      [SHOP, PROD],
    ],
    ["void_sale", "SELECT public.void_sale($1, $2) AS r", [PROD, SHOP]],
    ["prune_old_data", "SELECT public.prune_old_data() AS r", []],
    ["expire_trials", "SELECT public.expire_trials() AS r", []],
    [
      "log_rate_limit_event",
      "SELECT public.log_rate_limit_event($1, '/p', '1.1.1.1') AS r",
      [OWNER],
    ],
    ["refresh_sales_summary", "SELECT public.refresh_sales_summary() AS r", []],
  ];

  for (const [name, sql, params] of ANON_CALLS) {
    it(`${name}: refused by the privilege check, nothing changes`, async () => {
      const c0 = await counts();
      const r = await as("anon", null, sql, params);
      expect(r.error, name).toMatch(
        new RegExp(`permission denied for function ${name}`),
      );
      expect(await counts()).toEqual(c0);
    });
  }

  it("authenticated users cannot run the service-only jobs", async () => {
    for (const [name, sql, params] of ANON_CALLS.filter(([n]) =>
      ["prune_old_data", "expire_trials", "log_rate_limit_event"].includes(n),
    )) {
      const c0 = await counts();
      const r = await as("authenticated", OWNER, sql, params);
      expect(r.error, name).toMatch(
        new RegExp(`permission denied for function ${name}`),
      );
      expect(await counts()).toEqual(c0);
    }
  });

  it("what anon is MEANT to reach still works: log_security_event (allowed types) and check_is_owner_by_email", async () => {
    const ok = await as(
      "anon",
      null,
      "SELECT public.log_security_event('AUTH_FAILURE', '{}'::jsonb, 'warning') AS r",
    );
    expect(ok.error).toBeUndefined();
    const refused = await as(
      "anon",
      null,
      "SELECT public.log_security_event('SOMETHING_ELSE', '{}'::jsonb, 'warning') AS r",
    );
    expect(refused.error).toMatch(/Anonymous logging only allowed/);
    const owner = await as(
      "anon",
      null,
      "SELECT public.check_is_owner_by_email('owner@example.test') AS r",
    );
    expect(owner.row?.r).toBe(true);
  });

  it("RLS helper functions evaluated for PUBLIC policies still work for anon (a read does not error)", async () => {
    const r = await as(
      "anon",
      null,
      "SELECT count(*)::int AS n FROM public.shop_members",
    );
    expect(r.error).toBeUndefined();
    expect(r.row?.n).toBe(0);
  });
});

// ─── Behaviour: accept_shop_invite ────────────────────────────────────────────

describe("accept_shop_invite", () => {
  const state = (id: string) =>
    db.one<{ status: string; members: number }>(
      `SELECT i.status::text AS status,
              (SELECT count(*)::int FROM public.shop_members m WHERE m.shop_id = i.shop_id
                 AND m.user_id IN ('${NOMAIL}', '${OUTSIDER}', '${INVITEE}')) AS members
         FROM public.shop_invites i WHERE i.id = '${id}'`,
    );

  it("a signed-in user with a NULL e-mail is refused and nothing changes", async () => {
    const c0 = await counts();
    const r = await as(
      "authenticated",
      NOMAIL,
      "SELECT public.accept_shop_invite($1) AS r",
      [INV_NOMAIL],
    );
    expect(r.error).toMatch(/different email address/);
    expect(await counts()).toEqual(c0);
    expect(await state(INV_NOMAIL)).toEqual({ status: "pending", members: 0 });
  });

  it("a signed-in user with a different e-mail is refused and nothing changes", async () => {
    const c0 = await counts();
    const r = await as(
      "authenticated",
      OUTSIDER,
      "SELECT public.accept_shop_invite($1) AS r",
      [INV_OK],
    );
    expect(r.error).toMatch(/different email address/);
    expect(await counts()).toEqual(c0);
  });

  it("service_role has EXECUTE but the body refuses (no session): Unauthenticated, nothing changes", async () => {
    const c0 = await counts();
    const r = await as(
      "service_role",
      null,
      "SELECT public.accept_shop_invite($1) AS r",
      [INV_OK],
    );
    expect(r.error).toMatch(/Unauthenticated/);
    expect(await counts()).toEqual(c0);
    expect((await state(INV_OK)).status).toBe("pending");
  });

  it("an unknown invite id is refused", async () => {
    const r = await as(
      "authenticated",
      INVITEE,
      "SELECT public.accept_shop_invite($1) AS r",
      [ID(9999)],
    );
    expect(r.error).toMatch(/not found or no longer pending/);
  });

  it("the invited user (matching e-mail) still accepts: membership, invite status and profile are written", async () => {
    const r = await as(
      "authenticated",
      INVITEE,
      "SELECT public.accept_shop_invite($1) AS r",
      [INV_OK],
    );
    expect(r.error).toBeUndefined();
    const m = await db.one<{ role: string }>(
      `SELECT role::text FROM public.shop_members WHERE shop_id = '${SHOP}' AND user_id = '${INVITEE}'`,
    );
    expect(m.role).toBe("staff");
    expect((await state(INV_OK)).status).toBe("accepted");
    const p = await db.one<{ shop_id: string }>(
      `SELECT shop_id FROM public.profiles WHERE id = '${INVITEE}'`,
    );
    expect(p.shop_id).toBe(SHOP);
  });

  it("an expired invite is still refused", async () => {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO public.shop_invites (id, shop_id, inviter_id, email, role, status, expires_at)
       VALUES ('${ID(9123)}', '${SHOP}', '${OWNER}', 'outsider@example.test', 'staff', 'pending', now() - interval '1 day')`,
    );
    const r = await as(
      "authenticated",
      OUTSIDER,
      "SELECT public.accept_shop_invite($1) AS r",
      [ID(9123)],
    );
    expect(r.error).toMatch(/has expired/);
  });
});

// ─── Behaviour: roles on authorized functions (owner / staff / non-member / admin) ─

describe("authorization inside the functions is unchanged", () => {
  it("shop owner: can invite staff", async () => {
    const r = await as(
      "authenticated",
      OWNER,
      "SELECT public.create_shop_invite($1, 'new@example.test', 'staff') AS r",
      [SHOP],
    );
    expect(r.error).toBeUndefined();
  });

  it("staff member: cannot invite, cannot bulk delete, cannot delete the shop; can read low stock", async () => {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO public.products (id, shop_id, name, sku, category) VALUES ('${ID(9132)}', '${SHOP}', 'Staff target', 'ST-1', 'tires') ON CONFLICT DO NOTHING`,
    );
    const c0 = await counts();
    expect(
      (
        await as(
          "authenticated",
          STAFF,
          "SELECT public.create_shop_invite($1, 'x2@example.test', 'staff') AS r",
          [SHOP],
        )
      ).error,
    ).toMatch(/Only shop owners can invite staff/);
    expect(
      (
        await as(
          "authenticated",
          STAFF,
          "SELECT public.bulk_delete_products($1, ARRAY[$2]::uuid[]) AS r",
          [SHOP, PROD],
        )
      ).error,
    ).toMatch(/Only owners can bulk delete/);
    expect(
      (
        await as(
          "authenticated",
          STAFF,
          "SELECT public.owner_delete_shop($1) AS r",
          [SHOP],
        )
      ).error,
    ).toMatch(/Only the shop owner can delete/);
    // Staff may edit but not archive: an UPDATE-only path guarded by the owner check.
    expect(
      (
        await as(
          "authenticated",
          STAFF,
          "SELECT public.manage_product('ARCHIVE', $1::jsonb) AS r",
          [JSON.stringify({ id: ID(9132), shop_id: SHOP })],
        )
      ).error,
    ).toMatch(/Only owners can archive products/);
    expect(await counts()).toEqual(c0);
    expect(
      (
        await as(
          "authenticated",
          STAFF,
          "SELECT * FROM public.get_low_stock_products($1)",
          [SHOP],
        )
      ).error,
    ).toBeUndefined();
  });

  it("authenticated non-member: refused on every shop-scoped function, nothing changes", async () => {
    // A product the owner created, so UPDATE / ARCHIVE have a real target.
    const seeded = await as(
      "authenticated",
      OWNER,
      "SELECT public.manage_product('INSERT', $1::jsonb) AS r",
      [
        JSON.stringify({
          id: ID(9131),
          shop_id: SHOP,
          name: "Owner product",
          sku: "OWN-1",
          category: "tires",
        }),
      ],
    );
    expect(seeded.error).toBeUndefined();
    const c0 = await counts();
    const checks: Array<[string, unknown[], RegExp]> = [
      [
        "SELECT * FROM public.get_low_stock_products($1)",
        [SHOP],
        /Not authorized/,
      ],
      [
        "SELECT public.switch_active_shop($1) AS r",
        [SHOP],
        /Not a member of this shop/,
      ],
      [
        "SELECT public.create_shop_invite($1, 'o@example.test', 'staff') AS r",
        [SHOP],
        /Only shop owners can invite staff/,
      ],
      [
        "SELECT public.bulk_delete_products($1, ARRAY[$2]::uuid[]) AS r",
        [SHOP, PROD],
        /Only owners can bulk delete/,
      ],
      [
        "SELECT public.owner_delete_shop($1) AS r",
        [SHOP],
        /Only the shop owner can delete/,
      ],
      [
        "SELECT public.log_audit_event($1, 'e', 't', $2, '{}'::jsonb, 'info') AS r",
        [SHOP, PROD],
        /Not authorized for this shop/,
      ],
      [
        "SELECT public.setup_owner_shop($1, 'S', 'A', 'N') AS r",
        [OWNER],
        /Cannot setup shop for another user/,
      ],
      // UPDATE-only paths: no row is added or removed, so only the fingerprint sees a leak.
      [
        "SELECT public.manage_product('UPDATE', $1::jsonb) AS r",
        [JSON.stringify({ id: ID(9131), shop_id: SHOP, name: "hijacked" })],
        /Not authorized/,
      ],
      [
        "SELECT public.manage_product('ARCHIVE', $1::jsonb) AS r",
        [JSON.stringify({ id: ID(9131), shop_id: SHOP })],
        /Not authorized/,
      ],
    ];
    for (const [sql, params, re] of checks) {
      const r = await as("authenticated", OUTSIDER, sql, params);
      expect(r.error, sql).toMatch(re);
    }
    expect(await counts()).toEqual(c0);
  });

  it("platform admin who is not a member: the admin override of manage_product / bulk_delete_products still works", async () => {
    const created = await as(
      "authenticated",
      ADMIN,
      "SELECT public.manage_product('INSERT', $1::jsonb) AS r",
      [
        JSON.stringify({
          id: PROD,
          shop_id: SHOP,
          name: "Admin product",
          sku: "ADM-1",
          category: "tires",
          price: 100,
        }),
      ],
    );
    expect(created.error).toBeUndefined();
    const deleted = await as(
      "authenticated",
      ADMIN,
      "SELECT public.bulk_delete_products($1, ARRAY[$2]::uuid[]) AS r",
      [SHOP, PROD],
    );
    expect(deleted.error).toBeUndefined();
    const left = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.products WHERE id = '${PROD}'`,
    );
    expect(left.n).toBe(0);
  });
});

// ─── Behaviour: service-only jobs ─────────────────────────────────────────────

describe("service_role keeps the jobs it needs", () => {
  it("prune_old_data deletes only rows past retention", async () => {
    await db.asAdmin();
    await db.exec(`
      INSERT INTO public.audit_logs (event_type, entity_type, entity_id, created_at) VALUES
        ('old-prune',    'x', '${ID(1)}', now() - interval '2 years'),
        ('recent-prune', 'x', '${ID(1)}', now() - interval '1 day');
    `);
    const r = await as(
      "service_role",
      null,
      "SELECT public.prune_old_data() AS r",
    );
    expect(r.error).toBeUndefined();
    const left = await db.query<{ event_type: string }>(
      "SELECT event_type FROM public.audit_logs WHERE event_type IN ('old-prune', 'recent-prune')",
    );
    expect(left.map((x) => x.event_type)).toEqual(["recent-prune"]);
  });

  it("log_rate_limit_event records a row", async () => {
    const n0 = (await counts()).admin_logs;
    const r = await as(
      "service_role",
      null,
      "SELECT public.log_rate_limit_event($1, '/api/x', '9.9.9.9') AS r",
      [OWNER],
    );
    expect(r.error).toBeUndefined();
    expect((await counts()).admin_logs).toBe(n0 + 1);
  });

  it("expire_trials expires a lapsed trial and downgrades the owner's shops", async () => {
    await db.asAdmin();
    const plan = await db.one<{ id: string }>(
      "SELECT id FROM public.subscription_plans LIMIT 1",
    );
    await db.exec(`
      DELETE FROM public.subscriptions WHERE user_id = '${OWNER}';
      INSERT INTO public.subscriptions (user_id, plan_id, status, trial_ends_at)
        VALUES ('${OWNER}', '${plan.id}', 'trial', now() - interval '1 day');
      UPDATE public.shops SET plan = 'pro' WHERE id = '${SHOP}';
    `);
    const r = await as(
      "service_role",
      null,
      "SELECT public.expire_trials() AS r",
    );
    expect(r.error).toBeUndefined();
    expect(r.row?.r).toBeGreaterThanOrEqual(1);
    const s = await db.one<{ status: string; plan: string }>(
      `SELECT (SELECT status FROM public.subscriptions WHERE user_id = '${OWNER}') AS status,
              (SELECT plan FROM public.shops WHERE id = '${SHOP}') AS plan`,
    );
    expect(s).toEqual({ status: "expired", plan: "free" });
  });

  it("refresh_sales_summary still works for a signed-in user", async () => {
    expect(
      (
        await as(
          "authenticated",
          OWNER,
          "SELECT public.refresh_sales_summary() AS r",
        )
      ).error,
    ).toBeUndefined();
  });
});

// ─── Trigger and internal paths ───────────────────────────────────────────────

describe("trigger and internal functions still fire (grants and search_path pin did not break them)", () => {
  it("signup: handle_new_user creates a profile; shop insert: shops_init_plan runs", async () => {
    await db.asAdmin();
    const uid = ID(9150);
    await db.exec(
      `INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ('${uid}', 'fresh@example.test', '{}')`,
    );
    const p = await db.query(
      `SELECT id FROM public.profiles WHERE id = '${uid}'`,
    );
    expect(p.length).toBe(1);
    await db.exec(
      `INSERT INTO public.shops (id, name) VALUES ('${ID(9151)}', 'Trigger shop')`,
    );
    const s = await db.one<{ plan: string | null }>(
      `SELECT plan FROM public.shops WHERE id = '${ID(9151)}'`,
    );
    expect(s.plan).toBe("free");
  });

  it("a member role change is audited by audit_member_change (SECURITY DEFINER trigger with pinned path)", async () => {
    await db.asAdmin();
    const n0 = (await counts()).audit_logs;
    await db.exec(
      `UPDATE public.shop_members SET role = 'owner' WHERE shop_id = '${SHOP}' AND user_id = '${STAFF}'`,
    );
    expect((await counts()).audit_logs).toBe(n0 + 1);
    await db.exec(
      `UPDATE public.shop_members SET role = 'staff' WHERE shop_id = '${SHOP}' AND user_id = '${STAFF}'`,
    );
  });

  it("the inventory ledger immutability trigger (SECURITY DEFINER, pinned path) still refuses UPDATE and DELETE of a real row", async () => {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO public.inventory_movements (id, shop_id, movement_type, quantity)
       VALUES ('${ID(9160)}', '${SHOP}', 'RECEIVE', 5)`,
    );
    const upd = await db.tryExec(
      `UPDATE public.inventory_movements SET quantity = 6 WHERE id = '${ID(9160)}'`,
    );
    expect(upd).toMatch(/inventory_movements is immutable/);
    const del = await db.tryExec(
      `DELETE FROM public.inventory_movements WHERE id = '${ID(9160)}'`,
    );
    expect(del).toMatch(/inventory_movements is immutable/);
    const row = await db.one<{ quantity: number }>(
      `SELECT quantity FROM public.inventory_movements WHERE id = '${ID(9160)}'`,
    );
    expect(row.quantity).toBe(5);
  });
});

// ─── The migration file itself ────────────────────────────────────────────────

describe("the migration file", () => {
  it("is idempotent: a second run changes no privilege, config or body", async () => {
    const first = await functions();
    await db.exec(readMigration(MIGRATION).sql);
    const second = await functions();
    expect(second).toEqual(first);
  });

  it("is atomic: a failure before COMMIT leaves the privileges, config and body as they were", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      const err = await fresh.tryExec(
        withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
      );
      expect(err).toMatch(/division by zero/);
      const anon = await fresh.one<{
        ok: boolean;
        cfg: string[] | null;
        md5: string;
      }>(
        `SELECT has_function_privilege('anon', 'public.prune_old_data()', 'EXECUTE') AS ok,
                (SELECT proconfig FROM pg_proc WHERE oid = 'public.auth_role()'::regprocedure) AS cfg,
                (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.accept_shop_invite(uuid)'::regprocedure) AS md5`,
      );
      expect(anon.ok).toBe(true);
      expect(anon.cfg).toBeNull();
      expect(anon.md5).toBe(before["accept_shop_invite(p_invite_id uuid)"].md5);
    } finally {
      await fresh.close();
    }
  });

  it("refuses to run, changing nothing, when a function it names is missing", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      await fresh.exec("DROP FUNCTION public.expire_trials()");
      const err = await fresh.tryExec(readMigration(MIGRATION).sql);
      expect(err).toMatch(
        /Precondition failed: public\.expire_trials\(\) does not exist/,
      );
      const still = await fresh.one<{ ok: boolean }>(
        "SELECT has_function_privilege('anon', 'public.prune_old_data()', 'EXECUTE') AS ok",
      );
      expect(still.ok).toBe(true);
    } finally {
      await fresh.close();
    }
  });

  it("refuses to run, changing nothing, when a stale OVERLOAD of a touched function exists (it would stay anon-executable)", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      await fresh.exec(
        `CREATE FUNCTION public.prune_old_data(p_days integer) RETURNS integer LANGUAGE sql AS $fn$ SELECT 1 $fn$`,
      );
      const err = await fresh.tryExec(readMigration(MIGRATION).sql);
      expect(err).toMatch(
        /Precondition failed: expected exactly one public\.prune_old_data\(\) but found an overload/,
      );
      const still = await fresh.one<{ both: boolean; cfg: string[] | null }>(
        `SELECT has_function_privilege('anon', 'public.prune_old_data()', 'EXECUTE')
                 AND has_function_privilege('anon', 'public.prune_old_data(integer)', 'EXECUTE') AS both,
                (SELECT proconfig FROM pg_proc WHERE oid = 'public.auth_role()'::regprocedure) AS cfg`,
      );
      expect(still.both).toBe(true);
      expect(still.cfg).toBeNull();
    } finally {
      await fresh.close();
    }
  });

  it("refuses to run when accept_shop_invite is not the body it was written against", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      await fresh.exec(
        `CREATE OR REPLACE FUNCTION public.accept_shop_invite(p_invite_id uuid) RETURNS void
           LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN NULL; END; $$`,
      );
      const err = await fresh.tryExec(readMigration(MIGRATION).sql);
      expect(err).toMatch(
        /Precondition failed: accept_shop_invite is not the 057_invite_expiry body/,
      );
    } finally {
      await fresh.close();
    }
  });
});
