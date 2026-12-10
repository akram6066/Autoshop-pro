/**
 * Finding F1 (independent review): 20261126134000_one_pending_invite_per_shop_email.sql
 * must NEVER drop the old UNIQUE (shop_id, email, status) unless a valid replacement has
 * been verified. The earlier draft ran "CREATE UNIQUE INDEX IF NOT EXISTS" and then dropped
 * the constraint unconditionally, so a name collision made it report success and leave
 * the table with NO uniqueness rule at all.
 *
 * Every scenario runs on a fresh database built from the FULL migration chain (PGlite,
 * everything before 134000) and checks, besides the migration's own result:
 *   - the old constraint (kept or dropped as intended),
 *   - that the old rule is still ENFORCED when the migration refused (behaviour, not just catalog),
 *   - that no invitation row was changed or deleted.
 *
 * Covered: (1) a correct existing index, (2) wrong definitions, (3) the same name on another
 * relation, (4) invalid / not-ready / not-live index, (5) old constraint stays when verification
 * fails after a fresh build (fault injection), plus static checks of the migration text.
 *
 * Limits: PGlite is PostgreSQL 16/17 compiled to WASM, one connection. "Invalid" and
 * "not ready" are produced by editing pg_index (superuser catalog write); a real failed
 * CREATE INDEX CONCURRENTLY leaves the same flags but this was NOT reproduced on real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, readMigration, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { seedUsers } from "./roleHelpers";

const MIGRATION = "20261126134000_one_pending_invite_per_shop_email.sql";
const IDX = "shop_invites_one_pending_per_shop_email";
const OLD = "shop_invites_shop_id_email_status_key";
const OWNER = ID(9501);
const SHOP = ID(9510);
const SHOP2 = ID(9511);

/** Exactly what the migration builds. */
const CORRECT_INDEX = `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email) WHERE status = 'pending'`;

interface State {
  oldConstraint: number;
  index: {
    exists: boolean;
    def: string | null;
    valid: boolean | null;
    ready: boolean | null;
    table: string | null;
  };
  rows: { h: string; n: number };
  oldRuleEnforced: boolean;
  newRuleEnforced: boolean;
}

async function freshDb(): Promise<TestDb> {
  const db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [[OWNER, "owner@example.test"]]);
  // History that the OLD constraint allows (one row per status for a shop + e-mail) plus pending rows.
  await db.exec(`
    INSERT INTO public.shops (id, name) VALUES ('${SHOP}', 'S1'), ('${SHOP2}', 'S2');
    INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
      ('${SHOP}', '${OWNER}', 'a@example.test', 'staff', 'pending',  now() + interval '3 days', now()),
      ('${SHOP}', '${OWNER}', 'a@example.test', 'staff', 'expired',  now() - interval '9 days', now() - interval '16 days'),
      ('${SHOP}', '${OWNER}', 'a@example.test', 'staff', 'accepted', now() + interval '3 days', now() - interval '30 days'),
      ('${SHOP}', '${OWNER}', 'a@example.test', 'staff', 'rejected', now() + interval '3 days', now() - interval '20 days'),
      ('${SHOP}', '${OWNER}', 'b@example.test', 'staff', 'pending',  now() + interval '3 days', now()),
      ('${SHOP2}', '${OWNER}', 'a@example.test', 'staff', 'pending', now() + interval '3 days', now());`);
  return db;
}

async function state(db: TestDb): Promise<State> {
  await db.asAdmin();
  const c = await db.one<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'public.shop_invites'::regclass AND conname = '${OLD}'`,
  );
  const ix = await db.query<{
    def: string;
    valid: boolean;
    ready: boolean;
    tbl: string;
  }>(
    `SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid, i.indisready AS ready, i.indrelid::regclass::text AS tbl
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = '${IDX}'`,
  );
  const rows = await db.one<{ h: string; n: number }>(
    `SELECT COALESCE(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h, count(*)::int AS n FROM public.shop_invites x`,
  );
  // Behavioural probes, each rolled back.
  const probe = async (sql: string): Promise<string | null> => {
    await db.exec("BEGIN");
    let err: string | null = null;
    try {
      await db.exec(sql);
    } catch (e) {
      err = (e as Error).message;
    }
    await db.pg.exec("ROLLBACK").catch(() => undefined);
    return err;
  };
  const dupExpired = await probe(
    `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status) VALUES ('${SHOP2}', '${OWNER}', 'zz@example.test', 'staff', 'expired'), ('${SHOP2}', '${OWNER}', 'zz@example.test', 'staff', 'expired')`,
  );
  const dupPending = await probe(
    `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status) VALUES ('${SHOP2}', '${OWNER}', 'yy@example.test', 'staff', 'pending'), ('${SHOP2}', '${OWNER}', 'yy@example.test', 'staff', 'pending')`,
  );
  return {
    oldConstraint: c.n,
    index: {
      exists: ix.length > 0,
      def: ix[0]?.def ?? null,
      valid: ix[0]?.valid ?? null,
      ready: ix[0]?.ready ?? null,
      table: ix[0]?.tbl ?? null,
    },
    rows,
    oldRuleEnforced: dupExpired !== null && new RegExp(OLD).test(dupExpired),
    newRuleEnforced: dupPending !== null,
  };
}

const migrate = (db: TestDb, sql = readMigration(MIGRATION).sql) =>
  db.tryExec(sql);

/** Run a scenario on a fresh DB; the DB is closed afterwards. */
async function scenario(
  setup: string | ((db: TestDb) => Promise<void>),
  sql?: string,
) {
  const db = await freshDb();
  try {
    if (typeof setup === "string") await db.exec(setup);
    else await setup(db);
    const before = await state(db);
    const error = await migrate(db, sql);
    const after = await state(db);
    return { before, error, after };
  } finally {
    await db.close();
  }
}

/** A refusal must leave the table exactly as it was, with the old rule still in force. */
function expectSafeRefusal(
  r: Awaited<ReturnType<typeof scenario>>,
  message: RegExp,
) {
  expect(r.error).toMatch(message);
  expect(r.after.oldConstraint).toBe(1); // the old constraint was NOT dropped
  expect(r.after.oldRuleEnforced).toBe(true); // ... and still refuses a duplicate (shop, email, status)
  expect(r.after.rows).toEqual(r.before.rows); // nothing changed or deleted
  expect(r.after.index).toEqual(r.before.index); // no index built, replaced or dropped
}

let baseline: State;
beforeAll(async () => {
  const db = await freshDb();
  baseline = await state(db);
  await db.close();
}, 120_000);

describe("sanity of the harness (so the refusals below mean something)", () => {
  it("before the migration: the old constraint exists and is enforced, no replacement index exists, the new rule is also enforced", () => {
    expect(baseline.oldConstraint).toBe(1);
    expect(baseline.oldRuleEnforced).toBe(true);
    expect(baseline.index.exists).toBe(false);
    expect(baseline.rows.n).toBe(6);
  });
});

describe("F1.1 a correct existing index", () => {
  it("is verified and accepted; the old constraint is dropped; the index stays; rows are untouched", async () => {
    const r = await scenario(CORRECT_INDEX); // exactly what the migration would build, old constraint still there
    expect(r.error).toBeNull();
    expect(r.after.oldConstraint).toBe(0);
    expect(r.after.index).toMatchObject({
      exists: true,
      valid: true,
      ready: true,
      table: "shop_invites",
    });
    expect(r.after.rows).toEqual(r.before.rows);
    expect(r.after.newRuleEnforced).toBe(true);
    expect(r.after.oldRuleEnforced).toBe(false); // the duplicate-expired rows are now allowed
  });

  it("a fresh run builds, verifies and then drops; a re-run changes nothing", async () => {
    const db = await freshDb();
    try {
      expect(await migrate(db)).toBeNull();
      const once = await state(db);
      expect(once.oldConstraint).toBe(0);
      expect(once.index).toMatchObject({
        exists: true,
        valid: true,
        ready: true,
      });
      expect(await migrate(db)).toBeNull();
      expect(await state(db)).toEqual(once);
    } finally {
      await db.close();
    }
  });

  it("the index it builds has the exact verified definition (shop_id, email) WHERE status = 'pending'", async () => {
    const r = await scenario("SELECT 1");
    expect(r.error).toBeNull();
    expect(r.after.index.def).toMatch(
      /^CREATE UNIQUE INDEX shop_invites_one_pending_per_shop_email ON (public\.)?shop_invites USING btree \(shop_id, email\) WHERE \(status = 'pending'::(public\.)?invite_status\)$/,
    );
  });
});

describe("F1.2 a wrong definition under the target name is refused, and the old rule stays", () => {
  const WRONG: Array<[string, string]> = [
    [
      "non-partial unique (shop_id, email, role)",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email, role)`,
    ],
    [
      "partial but columns reversed",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (email, shop_id) WHERE status = 'pending'`,
    ],
    [
      "partial on the WRONG status",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email) WHERE status = 'accepted'`,
    ],
    [
      "partial with an EXTRA condition",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email) WHERE status = 'pending' AND role = 'staff'`,
    ],
    [
      "partial with an extra key column",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email, role) WHERE status = 'pending'`,
    ],
    [
      "partial with an INCLUDE column",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email) INCLUDE (role) WHERE status = 'pending'`,
    ],
    [
      "expression index lower(email)",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, lower(email)) WHERE status = 'pending'`,
    ],
    [
      "descending sort order",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email DESC) WHERE status = 'pending'`,
    ],
    [
      "non-default operator class",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email text_pattern_ops) WHERE status = 'pending'`,
    ],
    [
      "NULLS NOT DISTINCT",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email) NULLS NOT DISTINCT WHERE status = 'pending'`,
    ],
    [
      "right columns and predicate but NOT unique",
      `CREATE INDEX ${IDX} ON public.shop_invites (shop_id, email) WHERE status = 'pending'`,
    ],
    [
      "no predicate (plain unique on shop_id, email)",
      `CREATE UNIQUE INDEX ${IDX} ON public.shop_invites (shop_id, email)`,
    ],
  ];
  for (const [label, sql] of WRONG) {
    it(`${label}`, async () => {
      // a plain unique (shop_id, email) cannot be built over the seed history; build it on a clean table
      const setup =
        label.startsWith("no predicate") || label.startsWith("non-partial")
          ? async (db: TestDb) => {
              await db.exec(
                `CREATE TEMP TABLE zz_h AS SELECT * FROM public.shop_invites; DELETE FROM public.shop_invites;`,
              );
              await db.exec(sql);
              await db.exec(
                `INSERT INTO public.shop_invites SELECT * FROM zz_h WHERE status = 'pending' AND (shop_id, email) IN (SELECT shop_id, email FROM zz_h GROUP BY 1, 2 HAVING count(*) = 1)`,
              );
            }
          : sql;
      const r = await scenario(setup);
      expectSafeRefusal(
        r,
        /Precondition failed: index shop_invites_one_pending_per_shop_email exists with another definition|Verification failed: index shop_invites_one_pending_per_shop_email is not a plain unique index/,
      );
      expect(r.after.index.exists).toBe(true); // the foreign index was left alone, not "fixed"
    });
  }
});

describe("F1.3 the same name on ANOTHER relation is detected (the original silent-success bug)", () => {
  const OTHER: Array<[string, string]> = [
    [
      "an index on another table",
      `CREATE TABLE public.zz_other (a uuid); CREATE INDEX ${IDX} ON public.zz_other (a)`,
    ],
    ["a table", `CREATE TABLE public.${IDX} (x int)`],
    ["a view", `CREATE VIEW public.${IDX} AS SELECT 1 AS x`],
    ["a sequence", `CREATE SEQUENCE public.${IDX}`],
    [
      "a materialized view",
      `CREATE MATERIALIZED VIEW public.${IDX} AS SELECT 1 AS x`,
    ],
  ];
  for (const [label, sql] of OTHER) {
    it(`${label}: refused, old constraint kept and enforced, the other relation untouched`, async () => {
      const db = await freshDb();
      try {
        await db.exec(sql);
        const kindBefore = await db.one<{ k: string }>(
          `SELECT relkind::text AS k FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = '${IDX}'`,
        );
        const before = await state(db);
        const error = await migrate(db);
        const after = await state(db);
        expect(error).toMatch(
          /Precondition failed: the name shop_invites_one_pending_per_shop_email is already used by a relation that is not an index on public\.shop_invites/,
        );
        expect(after.oldConstraint).toBe(1);
        expect(after.oldRuleEnforced).toBe(true);
        expect(after.rows).toEqual(before.rows);
        const kindAfter = await db.one<{ k: string }>(
          `SELECT relkind::text AS k FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = '${IDX}'`,
        );
        expect(kindAfter.k).toBe(kindBefore.k);
        // and shop_invites itself gained no unique rule besides the old constraint
        const uniq = await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_index WHERE indrelid = 'public.shop_invites'::regclass AND indisunique AND NOT indisprimary`,
        );
        expect(uniq.n).toBe(1);
      } finally {
        await db.close();
      }
    });
  }
});

describe("F1.4 an invalid, not-ready or not-live index is refused", () => {
  const FLAGS: Array<[string, string, RegExp]> = [
    [
      "indisvalid = false",
      "indisvalid",
      /Verification failed: index shop_invites_one_pending_per_shop_email is not valid/,
    ],
    [
      "indisready = false",
      "indisready",
      /Verification failed: index shop_invites_one_pending_per_shop_email is not ready/,
    ],
    [
      "indislive = false",
      "indislive",
      /Verification failed: index shop_invites_one_pending_per_shop_email is not live/,
    ],
  ];
  for (const [label, column, message] of FLAGS) {
    it(`${label} on an otherwise correct index`, async () => {
      const r = await scenario(async (db) => {
        await db.exec(CORRECT_INDEX);
        await db.exec(
          `UPDATE pg_index SET ${column} = false WHERE indexrelid = 'public.${IDX}'::regclass`,
        );
      });
      expectSafeRefusal(r, message);
    });
  }
});

describe("F1.5 the old constraint survives a verification that fails AFTER a fresh build", () => {
  it("fault injection: the freshly built index is rejected by an (impossible) expected definition, the whole file rolls back", async () => {
    const original = readMigration(MIGRATION).sql;
    const injected = original.replace(
      "''pending''::(public\\.)?invite_status",
      "''never_pending''::(public\\.)?invite_status",
    );
    expect(injected).not.toBe(original); // the injection must have matched
    const r = await scenario("SELECT 1", injected);
    expect(r.error).toMatch(/exists with another definition/);
    expect(r.after.oldConstraint).toBe(1);
    expect(r.after.oldRuleEnforced).toBe(true);
    expect(r.after.index.exists).toBe(false); // the index that was built inside the failed transaction is gone
    expect(r.after.rows).toEqual(r.before.rows);
  });

  it("fault injection on the validity check: a built index that 'is not valid' also rolls everything back", async () => {
    const original = readMigration(MIGRATION).sql;
    const injected = original.replace(
      "IF NOT v_ix.indisvalid THEN",
      "IF TRUE THEN",
    );
    expect(injected).not.toBe(original);
    const r = await scenario("SELECT 1", injected);
    expect(r.error).toMatch(/is not valid/);
    expect(r.after.oldConstraint).toBe(1);
    expect(r.after.index.exists).toBe(false);
    expect(r.after.oldRuleEnforced).toBe(true);
  });
});

describe("F1 lock safety (round 2): bounded wait, strongest lock first", () => {
  // EVIDENCE LEVEL: PGlite has ONE connection, so a lock can never be contended and a real
  // lock_timeout can never fire. What is tested here is (a) the lock IS taken, in the right mode,
  // before anything else, (b) the timeout setting is transaction-local, (c) the failure handler and
  // the rollback, by SIMULATING lock_not_available. Real contention is a todo at the end.
  const LOCK_STMT = "LOCK TABLE public.shop_invites IN ACCESS EXCLUSIVE MODE;";

  it("holds an ACCESS EXCLUSIVE lock on shop_invites with lock_timeout = 5s while the transaction is open, then leaks neither", async () => {
    const db = await freshDb();
    try {
      const original = readMigration(MIGRATION).sql;
      const noCommit = original.replace(/\nCOMMIT;\s*$/, "\n");
      expect(noCommit).not.toBe(original);
      const defaultTimeout = (
        await db.one<{ v: string }>(
          "SELECT current_setting('lock_timeout') AS v",
        )
      ).v;
      await db.pg.exec(noCommit); // BEGIN ... everything ... (COMMIT withheld)
      try {
        const open = await db.query<{ mode: string; granted: boolean }>(
          `SELECT mode, granted FROM pg_locks WHERE locktype = 'relation' AND relation = 'public.shop_invites'::regclass AND pid = pg_backend_pid()`,
        );
        expect(open).toContainEqual({
          mode: "AccessExclusiveLock",
          granted: true,
        });
        expect(
          (
            await db.one<{ v: string }>(
              "SELECT current_setting('lock_timeout') AS v",
            )
          ).v,
        ).toBe("5s");
      } finally {
        await db.pg.exec("COMMIT");
      }
      const after = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'relation' AND relation = 'public.shop_invites'::regclass AND pid = pg_backend_pid() AND mode = 'AccessExclusiveLock'`,
      );
      expect(after[0].n).toBe(0); // released at COMMIT
      expect(
        (
          await db.one<{ v: string }>(
            "SELECT current_setting('lock_timeout') AS v",
          )
        ).v,
      ).toBe(defaultTimeout); // SET LOCAL did not leak
    } finally {
      await db.close();
    }
  });

  it("the lock is taken FIRST: running only step 0 (nothing after it) already holds ACCESS EXCLUSIVE and has built and dropped nothing", async () => {
    const db = await freshDb();
    try {
      const sql = readMigration(MIGRATION).sql;
      const cut = sql.indexOf("-- ─── 1. Preconditions");
      expect(cut).toBeGreaterThan(0);
      await db.pg.exec(sql.slice(0, cut)); // BEGIN; SET LOCAL ...; DO (lock) -- no COMMIT
      try {
        const held = await db.query<{ mode: string }>(
          `SELECT mode FROM pg_locks WHERE locktype = 'relation' AND relation = 'public.shop_invites'::regclass AND pid = pg_backend_pid() AND granted`,
        );
        expect(held.map((r) => r.mode)).toContain("AccessExclusiveLock");
        const idx = await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_class WHERE relname = '${IDX}'`,
        );
        const con = await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = '${OLD}'`,
        );
        expect({ idx: idx.n, con: con.n }).toEqual({ idx: 0, con: 1 });
      } finally {
        await db.pg.exec("ROLLBACK");
      }
    } finally {
      await db.close();
    }
  });

  it("a rolled-back run also leaves the session timeout untouched", async () => {
    const db = await freshDb();
    try {
      const defaultTimeout = (
        await db.one<{ v: string }>(
          "SELECT current_setting('lock_timeout') AS v",
        )
      ).v;
      await db.exec(
        CORRECT_INDEX.replace("(shop_id, email)", "(shop_id, email, role)"),
      ); // wrong definition: the file refuses
      expect(await migrate(db)).toMatch(/exists with another definition/);
      expect(
        (
          await db.one<{ v: string }>(
            "SELECT current_setting('lock_timeout') AS v",
          )
        ).v,
      ).toBe(defaultTimeout);
    } finally {
      await db.close();
    }
  });

  it("SIMULATED lock_not_available: reported as a precondition failure, nothing changed, old rule intact", async () => {
    const original = readMigration(MIGRATION).sql;
    const injected = original.replace(
      LOCK_STMT,
      "RAISE EXCEPTION 'simulated lock timeout' USING ERRCODE = 'lock_not_available';",
    );
    expect(injected).not.toBe(original); // the injection must have matched
    const r = await scenario("SELECT 1", injected);
    expect(r.error).toMatch(
      /Precondition failed: could not lock public\.shop_invites within 5 seconds/,
    );
    expect(r.error).toMatch(/old constraint is intact/);
    expect(r.after.oldConstraint).toBe(1);
    expect(r.after.oldRuleEnforced).toBe(true);
    expect(r.after.index.exists).toBe(false);
    expect(r.after.rows).toEqual(r.before.rows);
  });

  it("the simulated failure keeps its SQLSTATE (55P03) so a runner can tell 'busy, retry' from a real fault", async () => {
    const db = await freshDb();
    try {
      const injected = readMigration(MIGRATION).sql.replace(
        LOCK_STMT,
        "RAISE EXCEPTION 'simulated lock timeout' USING ERRCODE = 'lock_not_available';",
      );
      await db.pg.exec("RESET ROLE");
      let code: string | undefined;
      try {
        await db.pg.exec(injected);
      } catch (e) {
        code = (e as { code?: string }).code;
        await db.pg.exec("ROLLBACK").catch(() => undefined);
      }
      expect(code).toBe("55P03");
    } finally {
      await db.close();
    }
  });

  it("a missing table is still refused first, with the original message (nothing to lock)", async () => {
    const db = await freshDb();
    try {
      await db.exec(
        "ALTER TABLE public.shop_invites RENAME TO zz_shop_invites_moved",
      );
      expect(await migrate(db)).toMatch(
        /Precondition failed: public\.shop_invites does not exist \(nothing changed\)/,
      );
    } finally {
      await db.close();
    }
  });

  it.todo(
    "REAL POSTGRESQL (two connections): a transaction holding ACCESS SHARE on shop_invites makes the migration fail with 55P03 after ~5 s, the old constraint intact and no index left behind",
  );
  it.todo(
    "REAL POSTGRESQL (two connections): accept_shop_invite (SELECT then UPDATE) racing the migration: no deadlock is reported, the invitee's call waits and completes after COMMIT",
  );
  it.todo(
    "REAL POSTGRESQL (two connections): while the migration holds the lock, a reader of shop_invites blocks and resumes after COMMIT; no statement fails",
  );
});

describe("static checks of the migration text", () => {
  const code = readMigration(MIGRATION)
    .sql.split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");

  it("never uses CREATE INDEX ... IF NOT EXISTS (a name clash must be an error), and has exactly one DROP CONSTRAINT", () => {
    expect(code).not.toMatch(
      /CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS/i,
    );
    expect((code.match(/DROP CONSTRAINT/gi) ?? []).length).toBe(1);
  });

  it("the DROP CONSTRAINT comes after every verification step", () => {
    const drop = code.search(/DROP CONSTRAINT/i);
    for (const marker of [
      "is not valid",
      "is not ready",
      "is not live",
      "is not a plain unique index",
      "exists with another definition",
      "is already used by a relation",
    ]) {
      const at = code.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      expect(at, marker).toBeLessThan(drop);
    }
  });

  it("TEXT CHECK ONLY (behaviour is tested above): SET LOCAL lock_timeout and the LOCK precede every read, build and drop", () => {
    const setAt = code.search(/SET LOCAL lock_timeout = '5s';/);
    const lockAt = code.search(
      /LOCK TABLE public\.shop_invites IN ACCESS EXCLUSIVE MODE;/,
    );
    expect(setAt).toBeGreaterThan(-1);
    expect(lockAt).toBeGreaterThan(setAt);
    for (const marker of [
      "pg_get_constraintdef",
      "FROM pg_index",
      "count(*)",
      "CREATE UNIQUE INDEX",
      "DROP CONSTRAINT",
    ]) {
      const at = code.indexOf(marker);
      expect(at, marker).toBeGreaterThan(lockAt);
    }
  });

  it("is a single transaction", () => {
    expect(code.trim().startsWith("BEGIN;")).toBe(true);
    expect(code.trim().endsWith("COMMIT;")).toBe(true);
    expect((code.match(/^BEGIN;/gm) ?? []).length).toBe(1);
    expect((code.match(/^COMMIT;/gm) ?? []).length).toBe(1);
  });
});

afterAll(() => undefined);
