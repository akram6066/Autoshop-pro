/**
 * Finding F2 (independent review): the weekly prune must not depend on migration ORDER.
 *
 * 20261126131000 makes prune_old_data() expire pending invitations that are past expires_at.
 * Under the old UNIQUE (shop_id, email, status) that UPDATE collides when an 'expired' row
 * already exists for the same shop and e-mail, which aborted the WHOLE job (audit retention,
 * queue purge, invite deletion). 20261126134000 removes the cause but deliberately REFUSES in
 * several situations after 131000 has already committed. The function now contains the
 * conflict itself (sub-transaction, row-by-row fallback, honest counters), so the job always
 * completes and everything that CAN be expired is.
 *
 * Sequence proved here on ONE database (full migration chain, PGlite):
 *   1. 131000 applied, 134000 not applied           -> prune completes, skips only the conflicting rows
 *   2. 134000 refuses (an unknown unique index)       -> prune still completes the same way
 *   3. the cause is removed, 134000 applies           -> the next prune expires the rows it had skipped
 * plus: everything applied (no skips), the fast path without conflicts, other errors are NOT masked.
 *
 * Limits: PGlite, one connection. Real concurrency (a prune racing create_shop_invite) and the
 * Supabase CLI's real behaviour when a later migration refuses are NOT demonstrated here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, readMigration, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const UNIQ = "20261126134000_one_pending_invite_per_shop_email.sql";
const OWNER = ID(9601);
const S1 = ID(9610);
const S2 = ID(9611);

type Prune = Record<string, number | string>;

/**
 * History used by every scenario. Under the OLD rule these rows are legal (one row per status
 * for a shop and e-mail), and four pending invitations are past expires_at:
 *   c1@  in S1: expired + PENDING-past-expiry      -> collides under the old rule
 *   c2@  in S1: 3 x expired + PENDING-past-expiry  -> collides under the old rule
 *   n1@  in S1: PENDING-past-expiry only           -> no collision
 *   c1@  in S2: PENDING-past-expiry only           -> no collision (same address, other shop)
 * plus a live pending invite, and the OTHER tasks of the job (old audit rows, old synced queue
 * rows, expired / rejected invites older than 90 days).
 */
const SEED = `
  INSERT INTO public.shops (id, name) VALUES ('${S1}', 'S1'), ('${S2}', 'S2');
  UPDATE public.shops SET plan = 'pro';
  INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${S1}', '${OWNER}', 'owner'), ('${S2}', '${OWNER}', 'owner');
  INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
    ('${S1}', '${OWNER}', 'c1@example.test', 'staff', 'expired', now() - interval '20 days', now() - interval '27 days'),
    ('${S1}', '${OWNER}', 'c1@example.test', 'staff', 'pending', now() - interval '1 day',   now() - interval '8 days'),
    ('${S1}', '${OWNER}', 'c2@example.test', 'staff', 'expired', now() - interval '40 days', now() - interval '47 days'),
    ('${S1}', '${OWNER}', 'c2@example.test', 'staff', 'pending', now() - interval '2 days',  now() - interval '9 days'),
    ('${S1}', '${OWNER}', 'n1@example.test', 'staff', 'pending', now() - interval '3 days',  now() - interval '10 days'),
    ('${S2}', '${OWNER}', 'c1@example.test', 'staff', 'pending', now() - interval '4 days',  now() - interval '11 days'),
    ('${S1}', '${OWNER}', 'live@example.test', 'staff', 'pending', now() + interval '5 days', now()),
    ('${S1}', '${OWNER}', 'old-exp@example.test', 'staff', 'expired',  now() - interval '93 days', now() - interval '100 days'),
    ('${S1}', '${OWNER}', 'old-rej@example.test', 'staff', 'rejected', now() - interval '93 days', now() - interval '100 days'),
    ('${S1}', '${OWNER}', 'old-acc@example.test', 'staff', 'accepted', now() - interval '93 days', now() - interval '100 days');
  INSERT INTO public.audit_logs (event_type, entity_type, entity_id, created_at) VALUES
    ('old-audit', 'x', '${S1}', now() - interval '2 years'), ('recent-audit', 'x', '${S1}', now() - interval '1 day');
  INSERT INTO public.sync_queue (shop_id, table_name, operation, payload, status, created_at) VALUES
    ('${S1}', 'sales', 'INSERT', '{}', 'synced', now() - interval '100 days'),
    ('${S1}', 'sales', 'INSERT', '{}', 'synced', now() - interval '1 day');
  -- three MORE expired rows for c2@ (the old rule allows one per status, so these only exist under the new rule)`;

const SEED_MULTI_EXPIRED = `
  INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
    ('${S1}', '${OWNER}', 'c2@example.test', 'staff', 'expired', now() - interval '30 days', now() - interval '37 days'),
    ('${S1}', '${OWNER}', 'c2@example.test', 'staff', 'expired', now() - interval '35 days', now() - interval '42 days');`;

const prune = async (db: TestDb) => {
  const r = await runAs<{ r: Prune }>(
    db,
    "service_role",
    null,
    "SELECT public.prune_old_data() AS r",
  );
  return { error: r.error, result: r.rows?.[0]?.r };
};
const status = async (
  db: TestDb,
  shop: string,
  email: string,
): Promise<string[]> => {
  await db.asAdmin();
  return (
    await db.query<{ s: string }>(
      `SELECT status::text AS s FROM public.shop_invites WHERE shop_id = '${shop}' AND email = '${email}' ORDER BY status::text, created_at`,
    )
  ).map((r) => r.s);
};
const otherCleanup = async (db: TestDb) => {
  await db.asAdmin();
  return db.one<{
    old_audit: number;
    recent_audit: number;
    old_queue: number;
    recent_queue: number;
    old_exp: number;
    old_rej: number;
    old_acc: number;
  }>(
    `SELECT (SELECT count(*)::int FROM public.audit_logs WHERE event_type = 'old-audit') AS old_audit,
            (SELECT count(*)::int FROM public.audit_logs WHERE event_type = 'recent-audit') AS recent_audit,
            (SELECT count(*)::int FROM public.sync_queue WHERE created_at < now() - interval '90 days') AS old_queue,
            (SELECT count(*)::int FROM public.sync_queue WHERE created_at >= now() - interval '90 days') AS recent_queue,
            (SELECT count(*)::int FROM public.shop_invites WHERE email = 'old-exp@example.test') AS old_exp,
            (SELECT count(*)::int FROM public.shop_invites WHERE email = 'old-rej@example.test') AS old_rej,
            (SELECT count(*)::int FROM public.shop_invites WHERE email = 'old-acc@example.test') AS old_acc`,
  );
};

// ── Sequence on ONE database: 131000 applied, 134000 pending -> refused -> established ──────────
let db: TestDb;
const seq: {
  seeded?: Awaited<ReturnType<typeof otherCleanup>>;
  pending?: Awaited<ReturnType<typeof prune>>;
  afterPending?: {
    c1: string[];
    c2: string[];
    n1: string[];
    s2c1: string[];
    live: string[];
  };
  cleanupAfterPending?: Awaited<ReturnType<typeof otherCleanup>>;
  refusal?: string | null;
  refused?: Awaited<ReturnType<typeof prune>>;
  refusedState?: { old: number; idx: number };
  resumed?: Awaited<ReturnType<typeof prune>>;
  afterResume?: {
    c1: string[];
    c2: string[];
    n1: string[];
    s2c1: string[];
    live: string[];
  };
  established?: string | null;
  rowsAtResume?: number;
  rowsAfterResume?: number;
  again?: Awaited<ReturnType<typeof prune>>;
} = {};

const snapshotStatuses = async (d: TestDb) => ({
  c1: await status(d, S1, "c1@example.test"),
  c2: await status(d, S1, "c2@example.test"),
  n1: await status(d, S1, "n1@example.test"),
  s2c1: await status(d, S2, "c1@example.test"),
  live: await status(d, S1, "live@example.test"),
});

beforeAll(async () => {
  // Everything up to (and including) 131000; 134000 NOT applied: the old UNIQUE (shop_id, email, status) is in force.
  db = await fullChainDb({ before: UNIQ });
  await seedUsers(db, [[OWNER, "owner@example.test"]]);
  await db.exec(SEED);
  seq.seeded = await otherCleanup(db);

  // 1. 131000 applied, 134000 pending
  seq.pending = await prune(db);
  seq.afterPending = await snapshotStatuses(db);
  seq.cleanupAfterPending = await otherCleanup(db);

  // 2. 134000 refuses (an extra unique index it does not know) and prune still completes safely
  await db.exec(
    "CREATE UNIQUE INDEX zz_unknown_rule ON public.shop_invites (id, email)",
  );
  seq.refusal = await db.tryExec(readMigration(UNIQ).sql);
  seq.refusedState = await db.one<{ old: number; idx: number }>(
    `SELECT (SELECT count(*)::int FROM pg_constraint WHERE conname = 'shop_invites_shop_id_email_status_key') AS old,
            (SELECT count(*)::int FROM pg_indexes WHERE indexname = 'shop_invites_one_pending_per_shop_email') AS idx`,
  );
  seq.refused = await prune(db);

  // 3. cause removed, 134000 applies, cleanup resumes
  await db.exec("DROP INDEX zz_unknown_rule");
  seq.rowsAtResume = (
    await db.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.shop_invites",
    )
  ).n;
  seq.established = await db.tryExec(readMigration(UNIQ).sql);
  seq.resumed = await prune(db);
  seq.afterResume = await snapshotStatuses(db);
  seq.rowsAfterResume = (
    await db.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.shop_invites",
    )
  ).n;
  seq.again = await prune(db);
}, 180_000);
afterAll(async () => db?.close());

describe("the scenario data is what the tests below assume", () => {
  it("the other cleanup targets exist before the first run (one old row of each kind)", () => {
    expect(seq.seeded).toEqual({
      old_audit: 1,
      recent_audit: 1,
      old_queue: 1,
      recent_queue: 1,
      old_exp: 1,
      old_rej: 1,
      old_acc: 1,
    });
  });

  it("under the old rule: 4 pending invitations are past expiry and exactly 2 of them have an 'expired' twin for the same shop and e-mail", async () => {
    const d = await fullChainDb({ before: UNIQ });
    try {
      await seedUsers(d, [[OWNER, "owner@example.test"]]);
      await d.exec(SEED);
      const c = await d.one<{ stale: number; colliding: number }>(
        `SELECT count(*)::int AS stale,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.shop_invites t
                                   WHERE t.shop_id = p.shop_id AND t.email = p.email AND t.status = 'expired'))::int AS colliding
           FROM public.shop_invites p WHERE p.status = 'pending' AND p.expires_at < now()`,
      );
      expect(c).toEqual({ stale: 4, colliding: 2 });
    } finally {
      await d.close();
    }
  });
});

describe("F2.2 131000 applied while 134000 has NOT been applied", () => {
  it("prune_old_data completes (no error) although two pending invitations cannot be expired under the old rule", () => {
    expect(seq.pending?.error).toBeUndefined();
    expect(seq.pending?.result).toBeDefined();
  });

  it("expires every invitation that CAN be expired and reports the rest honestly: expired = 2, skipped = 2", () => {
    expect(seq.pending?.result).toMatchObject({
      invites_expired: 2,
      invites_expiry_skipped: 2,
    });
    expect(seq.afterPending).toEqual({
      c1: ["expired", "pending"], // conflicting: stays pending (NOT claimed as expired)
      c2: ["expired", "pending"], // conflicting: stays pending
      n1: ["expired"], // expired
      s2c1: ["expired"], // expired (same address, other shop: no conflict)
      live: ["pending"], // not stale: untouched
    });
  });

  it("the skipped invitations are never counted as expired: invites_expired matches what really changed", () => {
    const changed = ["n1", "s2c1"].length;
    expect(seq.pending?.result?.invites_expired).toBe(changed);
  });

  it("PRESERVES normal cleanup of unrelated data in the same run", () => {
    expect(seq.pending?.result).toMatchObject({
      audit_logs_deleted: 1,
      sync_queue_deleted: 1,
      invites_deleted: 2,
    });
    expect(seq.cleanupAfterPending).toEqual({
      old_audit: 0,
      recent_audit: 1,
      old_queue: 0,
      recent_queue: 1,
      old_exp: 0,
      old_rej: 0,
      old_acc: 1,
    });
  });

  it("keeps every existing result key and adds invites_expiry_skipped", () => {
    for (const k of [
      "audit_logs_deleted",
      "sync_queue_deleted",
      "invites_deleted",
      "invites_expired",
      "invites_expiry_skipped",
      "pruned_at",
    ]) {
      expect(seq.pending?.result).toHaveProperty(k);
    }
  });
});

describe("F2.3 134000 REFUSES after 131000 has committed", () => {
  it("the refusal changes nothing: the old constraint stays and no replacement index exists", () => {
    expect(seq.refusal).toMatch(
      /Precondition failed: shop_invites has 1 other unique rule/,
    );
    expect(seq.refusedState).toEqual({ old: 1, idx: 0 });
  });

  it("the cleanup job still completes safely in that state (the two conflicting rows are skipped again, nothing else to do)", () => {
    expect(seq.refused?.error).toBeUndefined();
    expect(seq.refused?.result).toMatchObject({
      invites_expired: 0,
      invites_expiry_skipped: 2,
      audit_logs_deleted: 0,
      sync_queue_deleted: 0,
      invites_deleted: 0,
    });
  });
});

describe("F2.4 cleanup resumes after the replacement index is established", () => {
  it("134000 applies once the cause is removed", () => {
    expect(seq.established).toBeNull();
  });

  it("the next run expires exactly the rows that had been skipped, and nothing is skipped any more", () => {
    expect(seq.resumed?.error).toBeUndefined();
    expect(seq.resumed?.result).toMatchObject({
      invites_expired: 2,
      invites_expiry_skipped: 0,
    });
    expect(seq.afterResume).toEqual({
      c1: ["expired", "expired"],
      c2: ["expired", "expired"],
      n1: ["expired"],
      s2c1: ["expired"],
      live: ["pending"],
    });
  });

  it("no invitation row is deleted by establishing the index or by the resumed run (history preserved)", () => {
    expect(seq.rowsAfterResume).toBe(seq.rowsAtResume);
  });

  it("it is repeatable: the following run has nothing left to expire", () => {
    expect(seq.again?.result).toMatchObject({
      invites_expired: 0,
      invites_expiry_skipped: 0,
    });
  });
});

describe("F2.1 both migrations applied successfully (fresh database, whole chain)", () => {
  it("expires every stale invitation in one pass, skips nothing, completes the other cleanup", async () => {
    const d = await fullChainDb(); // includes 131000 and 134000
    try {
      await seedUsers(d, [[OWNER, "owner@example.test"]]);
      await d.exec(SEED + SEED_MULTI_EXPIRED);
      const r = await prune(d);
      expect(r.error).toBeUndefined();
      expect(r.result).toMatchObject({
        invites_expired: 4,
        invites_expiry_skipped: 0,
        audit_logs_deleted: 1,
        sync_queue_deleted: 1,
        invites_deleted: 2,
      });
      expect(await status(d, S1, "c2@example.test")).toEqual([
        "expired",
        "expired",
        "expired",
        "expired",
      ]); // 4 expired rows, one address, allowed
      expect(await status(d, S1, "c1@example.test")).toEqual([
        "expired",
        "expired",
      ]);
    } finally {
      await d.close();
    }
  });
});

describe("the containment is narrow and honest", () => {
  it("fast path: with no conflicts under the OLD rule everything is expired in one statement, skipped = 0", async () => {
    const d = await fullChainDb({ before: UNIQ });
    try {
      await seedUsers(d, [[OWNER, "owner@example.test"]]);
      await d.exec(`
        INSERT INTO public.shops (id, name) VALUES ('${S1}', 'S1'); UPDATE public.shops SET plan = 'pro';
        INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
          ('${S1}', '${OWNER}', 'x1@example.test', 'staff', 'pending', now() - interval '1 day', now() - interval '8 days'),
          ('${S1}', '${OWNER}', 'x2@example.test', 'staff', 'pending', now() - interval '2 day', now() - interval '9 days'),
          ('${S1}', '${OWNER}', 'x3@example.test', 'staff', 'pending', now() + interval '2 day', now())`);
      const r = await prune(d);
      expect(r.result).toMatchObject({
        invites_expired: 2,
        invites_expiry_skipped: 0,
      });
    } finally {
      await d.close();
    }
  });

  it("only THE expected conflict is contained: any other error still aborts the job and rolls ALL of it back (non-23505 error)", async () => {
    const d = await fullChainDb({ before: UNIQ });
    try {
      await seedUsers(d, [[OWNER, "owner@example.test"]]);
      await d.exec(SEED);
      await d.exec(`
        CREATE FUNCTION public.zz_boom() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'boom: unrelated failure' USING ERRCODE = 'P0001'; END $f$;
        CREATE TRIGGER zz_boom BEFORE UPDATE ON public.shop_invites FOR EACH ROW EXECUTE FUNCTION public.zz_boom();`);
      const r = await prune(d);
      expect(r.error).toMatch(/boom: unrelated failure/);
      const c = await otherCleanup(d);
      expect(c.old_audit).toBe(1); // the failed job changed NOTHING (including the cleanup after the sweep)
      expect(await status(d, S1, "n1@example.test")).toEqual(["pending"]);
    } finally {
      await d.close();
    }
  });

  it("the function keeps its attributes and its service_role-only grant", async () => {
    await db.asAdmin();
    const f = await db.one<{
      definer: boolean;
      cfg: string[];
      anon: boolean;
      auth: boolean;
      svc: boolean;
    }>(
      `SELECT prosecdef AS definer, proconfig AS cfg,
              has_function_privilege('anon', oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', oid, 'EXECUTE') AS auth,
              has_function_privilege('service_role', oid, 'EXECUTE') AS svc
         FROM pg_proc WHERE oid = 'public.prune_old_data()'::regprocedure`,
    );
    expect(f).toEqual({
      definer: true,
      cfg: ["search_path=public, pg_temp"],
      anon: false,
      auth: false,
      svc: true,
    });
    expect(
      (
        await runAs(
          db,
          "authenticated",
          OWNER,
          "SELECT public.prune_old_data()",
        )
      ).error,
    ).toMatch(/permission denied/);
  });

  it("131000 is idempotent and refuses a prune_old_data body that lacks the 042 identifiers", async () => {
    const d = await fullChainDb({ before: UNIQ });
    try {
      const sql = readMigration(
        "20261126131000_expire_stale_invites_in_prune.sql",
      ).sql;
      expect(await d.tryExec(sql)).toBeNull();
      await d.exec(
        "CREATE OR REPLACE FUNCTION public.prune_old_data() RETURNS jsonb LANGUAGE sql AS $f$ SELECT '{}'::jsonb $f$",
      );
      expect(await d.tryExec(sql)).toMatch(
        /Precondition failed: prune_old_data is not the 042\/057 definition \(missing "v_audit_deleted"\)/,
      );
    } finally {
      await d.close();
    }
  });

  describe("131000 precondition (round 2: more than one substring)", () => {
    const FILE = "20261126131000_expire_stale_invites_in_prune.sql";
    /** Everything the 042 body contains, so the identifier check passes; variants add to it. */
    const body = (extra: string) => `
      CREATE OR REPLACE FUNCTION public.prune_old_data() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
      DECLARE v_audit_deleted bigint; v_queue_deleted bigint; v_invites_deleted bigint;
      BEGIN
        DELETE FROM public.audit_logs WHERE created_at < now() - interval '1 year';
        DELETE FROM public.sync_queue WHERE status = 'synced' AND created_at < now() - interval '90 days';
        DELETE FROM public.shop_invites WHERE status IN ('expired','rejected') AND created_at < now() - interval '90 days';
        ${extra}
        RETURN jsonb_build_object('audit_logs_deleted', 0, 'sync_queue_deleted', 0, 'invites_deleted', 0);
      END $f$;`;

    it("accepts the real 042 definition (applied before 131000) and its own output on a re-run", async () => {
      const d = await fullChainDb({ before: FILE });
      try {
        const sql = readMigration(FILE).sql;
        expect(await d.tryExec(sql)).toBeNull();
        expect(await d.tryExec(sql)).toBeNull();
      } finally {
        await d.close();
      }
    });

    for (const [label, extra, message] of [
      [
        "a later body that also deletes from another table",
        "DELETE FROM public.sales WHERE false;",
        /touches unknown table\(s\) sales/,
      ],
      [
        "a body that updates another table",
        "UPDATE public.shops SET name = name WHERE false;",
        /touches unknown table\(s\) shops/,
      ],
      [
        "an unmarked invite-expiry sweep written by hand",
        "UPDATE public.shop_invites SET status = 'expired' WHERE false; PERFORM 'invites_expired';",
        /unmarked invite expiry/,
      ],
      [
        "a half-present marker",
        "-- [invite-expiry:begin]",
        /incomplete invite-expiry marker/,
      ],
    ] as Array<[string, string, RegExp]>) {
      it(`refuses ${label}, changing nothing`, async () => {
        const d = await fullChainDb({ before: FILE });
        try {
          await d.exec(body(extra));
          const before = (
            await d.one<{ s: string }>(
              "SELECT prosrc AS s FROM pg_proc WHERE oid = 'public.prune_old_data()'::regprocedure",
            )
          ).s;
          expect(await d.tryExec(readMigration(FILE).sql)).toMatch(message);
          const after = (
            await d.one<{ s: string }>(
              "SELECT prosrc AS s FROM pg_proc WHERE oid = 'public.prune_old_data()'::regprocedure",
            )
          ).s;
          expect(after).toBe(before); // the foreign body was NOT overwritten
        } finally {
          await d.close();
        }
      });
    }
  });

  describe("unrelated unique violations (23505) are NOT contained (round 2)", () => {
    // PGlite evidence: single connection. SQLSTATE and the constraint identity are real PostgreSQL
    // diagnostics, so they are a faithful test of GET STACKED DIAGNOSTICS here.
    const TRIGGER_OTHER_TABLE = `
      CREATE TABLE public.zz_other (id int PRIMARY KEY);
      INSERT INTO public.zz_other VALUES (1);
      CREATE FUNCTION public.zz_dup() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.zz_other VALUES (1); RETURN NEW; END $f$;
      CREATE TRIGGER zz_dup BEFORE UPDATE ON public.shop_invites FOR EACH ROW EXECUTE FUNCTION public.zz_dup();`;

    async function expectJobFailsAndRollsBack(d: TestDb, constraint: RegExp) {
      const r = await prune(d);
      expect(r.error).toMatch(constraint);
      expect((r as { error?: string }).error).toBeDefined();
      const c = await otherCleanup(d);
      expect(c.old_audit).toBe(1); // nothing of the job persisted
      expect(c.old_queue).toBe(1);
      expect(c.old_exp).toBe(1);
      expect(await status(d, S1, "n1@example.test")).toEqual(["pending"]); // not expired
      expect(await status(d, S1, "c1@example.test")).toEqual([
        "expired",
        "pending",
      ]);
    }

    it("BEFORE 134000: a trigger on shop_invites that hits a unique key of ANOTHER table fails the whole job, error unchanged", async () => {
      const d = await fullChainDb({ before: UNIQ });
      try {
        await seedUsers(d, [[OWNER, "owner@example.test"]]);
        await d.exec(SEED);
        await d.exec(TRIGGER_OTHER_TABLE);
        const r = await runAs(
          d,
          "service_role",
          null,
          "SELECT public.prune_old_data()",
        );
        expect(r.code).toBe("23505"); // the ORIGINAL SQLSTATE, not a rewrapped one
        await expectJobFailsAndRollsBack(d, /zz_other_pkey/);
      } finally {
        await d.close();
      }
    });

    it("AFTER 134000 (whole chain): the same foreign 23505 fails the job (no uniqueness conflict is expected any more)", async () => {
      const d = await fullChainDb();
      try {
        await seedUsers(d, [[OWNER, "owner@example.test"]]);
        await d.exec(SEED);
        await d.exec(TRIGGER_OTHER_TABLE);
        await expectJobFailsAndRollsBack(d, /zz_other_pkey/);
      } finally {
        await d.close();
      }
    });

    it("a different unique index ON shop_invites itself (not the old constraint) is also re-raised, with its own name", async () => {
      const d = await fullChainDb({ before: UNIQ });
      try {
        await seedUsers(d, [[OWNER, "owner@example.test"]]);
        await d.exec(SEED);
        await d.exec(`
          INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at)
            VALUES ('${S2}', '${OWNER}', 'n1@example.test', 'staff', 'expired', now() - interval '30 days', now() - interval '31 days');
          CREATE UNIQUE INDEX zz_expired_n1 ON public.shop_invites (email) WHERE status = 'expired' AND email = 'n1@example.test';`);
        const r = await prune(d);
        expect(r.error).toMatch(/zz_expired_n1/);
        const c = await otherCleanup(d);
        expect(c.old_audit).toBe(1);
        expect(await status(d, S1, "n1@example.test")).toEqual(["pending"]);
      } finally {
        await d.close();
      }
    });

    it("the EXPECTED historical conflict is still contained in the same database state (control for the three tests above)", async () => {
      const d = await fullChainDb({ before: UNIQ });
      try {
        await seedUsers(d, [[OWNER, "owner@example.test"]]);
        await d.exec(SEED);
        const r = await prune(d);
        expect(r.error).toBeUndefined();
        expect(r.result).toMatchObject({
          invites_expired: 2,
          invites_expiry_skipped: 2,
        });
      } finally {
        await d.close();
      }
    });
  });

  it.todo(
    "a prune racing a concurrent create_shop_invite on the same (shop, e-mail) (needs two real connections; PGlite has one)",
  );
});
