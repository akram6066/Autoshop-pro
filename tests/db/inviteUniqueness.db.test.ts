/**
 * Phase 5 N1 + N2: invitation uniqueness (20261126134000_one_pending_invite_per_shop_email.sql).
 *
 * The old rule UNIQUE (shop_id, email, status) forbade two rows in ANY status for one
 * (shop, email). The intended rule is "at most one PENDING invitation". Proven on the
 * full migration chain (PGlite):
 *   BEFORE: create_shop_invite fails on the 3rd invitation (N2); prune_old_data fails as a
 *           whole when it expires a pending invite and an expired one exists (N1), so its
 *           other cleanup does not happen either; accepting or rejecting twice fails too.
 *   AFTER : all of those work, history is preserved (no row is deleted or rewritten by the
 *           migration), exactly one pending invitation per (shop, e-mail) is still enforced,
 *           the same e-mail may be pending in two shops, and the weekly prune completes all
 *           of its tasks.
 *
 * Not provable on PGlite (one session): two simultaneous create_shop_invite calls racing
 * for the same (shop, e-mail). The partial unique index is what arbitrates that (one wins,
 * the other gets 23505); the index definition is tested, the race itself is a todo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ID,
  readMigration,
  withInjectedFailureBeforeCommit,
  TestDb,
} from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const MIGRATION = "20261126134000_one_pending_invite_per_shop_email.sql";
const OWNER = ID(9701),
  OWNER2 = ID(9702),
  I1 = ID(9703),
  I2 = ID(9704),
  I3 = ID(9705);
const S1 = ID(9710),
  S2 = ID(9711),
  S3 = ID(9712),
  S4 = ID(9713),
  S5 = ID(9714);
const INDEX = "shop_invites_one_pending_per_shop_email";
const OLD_CONSTRAINT = "shop_invites_shop_id_email_status_key";

const INVITE = "SELECT public.create_shop_invite($1, $2, 'staff') AS id";
const invite = (db: TestDb, owner: string, shop: string, email: string) =>
  runAs<{ id: string }>(db, "authenticated", owner, INVITE, [shop, email]);
const accept = (db: TestDb, uid: string, id: string) =>
  runAs(db, "authenticated", uid, "SELECT public.accept_shop_invite($1) AS r", [
    id,
  ]);
const reject = (db: TestDb, uid: string, id: string) =>
  runAs(db, "authenticated", uid, "SELECT public.reject_shop_invite($1) AS r", [
    id,
  ]);
const prune = (db: TestDb) =>
  runAs<{ r: Record<string, number> }>(
    db,
    "service_role",
    null,
    "SELECT public.prune_old_data() AS r",
  );

const rows = async (db: TestDb, shop: string, email: string) => {
  await db.asAdmin();
  return db.query<{ id: string; status: string }>(
    `SELECT id, status::text AS status FROM public.shop_invites WHERE shop_id = '${shop}' AND email = '${email}' ORDER BY created_at, id`,
  );
};
const count = async (db: TestDb, where: string) => {
  await db.asAdmin();
  return (
    await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.shop_invites WHERE ${where}`,
    )
  ).n;
};
const fingerprint = async (db: TestDb) => {
  await db.asAdmin();
  return await db.one<{ h: string; n: number }>(
    `SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h, count(*)::int AS n FROM public.shop_invites x`,
  );
};
const fnFingerprint = async (db: TestDb) => {
  await db.asAdmin();
  return db.query<{ k: string; v: string }>(
    `SELECT proname k, md5(prosrc) || COALESCE(proacl::text, '') || COALESCE(proconfig::text, '') v FROM pg_proc
      WHERE pronamespace = 'public'::regnamespace AND proname IN ('create_shop_invite','accept_shop_invite','reject_shop_invite','prune_old_data') ORDER BY 1`,
  );
};

let db: TestDb;
const before: Record<string, unknown> = {};
let invitesBefore: { h: string; n: number };
let fnsBefore: Array<{ k: string; v: string }>;
let policiesBefore: string;

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [OWNER, "owner@example.test"],
    [OWNER2, "owner2@example.test"],
    [I1, "i1@example.test"],
    [I2, "i2@example.test"],
    [I3, "i3@example.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id, name) VALUES ${[S1, S2, S3, S4, S5].map((s, i) => `('${s}', 'Shop ${i + 1}')`).join(", ")};
    UPDATE public.shops SET plan = 'pro';
    INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
      ${[S1, S2, S3, S4].map((s) => `('${s}', '${OWNER}', 'owner')`).join(", ")}, ('${S5}', '${OWNER2}', 'owner');`);

  // ── BEFORE: N2. 1st and 2nd invitation to one e-mail work, the 3rd does not.
  before.send1 = (await invite(db, OWNER, S1, "y@example.test")).error;
  before.send2 = (await invite(db, OWNER, S1, "y@example.test")).error;
  before.send3 = (await invite(db, OWNER, S1, "y@example.test")).error;

  // ── BEFORE: N1. An expired row already exists; a newer pending row is past expiry.
  // Plus the OTHER tasks of the weekly job, so we can see whether they still happen.
  await db.exec(`
    INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
      ('${S2}', '${OWNER}', 'e@example.test',       'staff', 'expired',  now() - interval '20 days',  now() - interval '27 days'),
      ('${S2}', '${OWNER}', 'e@example.test',       'staff', 'pending',  now() - interval '1 day',    now() - interval '8 days'),
      ('${S2}', '${OWNER}', 'old-exp@example.test', 'staff', 'expired',  now() - interval '93 days',  now() - interval '100 days'),
      ('${S2}', '${OWNER}', 'old-rej@example.test', 'staff', 'rejected', now() - interval '93 days',  now() - interval '100 days'),
      ('${S2}', '${OWNER}', 'old-acc@example.test', 'staff', 'accepted', now() - interval '93 days',  now() - interval '100 days'),
      ('${S2}', '${OWNER}', 'new-exp@example.test', 'staff', 'expired',  now() - interval '2 days',   now() - interval '9 days');
    INSERT INTO public.audit_logs (event_type, entity_type, entity_id, created_at) VALUES
      ('old-audit', 'x', '${S1}', now() - interval '2 years'), ('recent-audit', 'x', '${S1}', now() - interval '1 day');
    INSERT INTO public.sync_queue (shop_id, table_name, operation, payload, status, created_at) VALUES
      ('${S1}', 'sales', 'INSERT', '{}', 'synced', now() - interval '100 days'),
      ('${S1}', 'sales', 'INSERT', '{}', 'synced', now() - interval '1 day');`);
  // N1's root cause, shown directly: the sweep's own UPDATE, run bare (this is all the ORIGINAL
  // unguarded sweep did), violates the old constraint. prune_old_data() itself no longer fails
  // here (finding F2: it contains this conflict); that is proved in inviteMigrationOrdering.db.test.ts.
  before.sweepStatementError = await db.tryExec(
    "UPDATE public.shop_invites SET status = 'expired' WHERE status = 'pending' AND expires_at < now()",
  );

  // ── BEFORE: the same family. Accepting twice / rejecting twice for one (shop, e-mail).
  const a1 = await invite(db, OWNER, S3, "i1@example.test");
  before.acceptFirst = (await accept(db, I1, a1.rows![0].id)).error;
  await db.exec(
    `DELETE FROM public.shop_members WHERE shop_id = '${S3}' AND user_id = '${I1}'`,
  );
  const a2 = await invite(db, OWNER, S3, "i1@example.test");
  before.secondInviteId = a2.rows![0].id;
  before.acceptSecond = (
    await accept(db, I1, before.secondInviteId as string)
  ).error;

  const r1 = await invite(db, OWNER, S3, "i2@example.test");
  before.rejectFirst = (await reject(db, I2, r1.rows![0].id)).error;
  const r2 = await invite(db, OWNER, S3, "i2@example.test");
  before.rejectSecondId = r2.rows![0].id;
  before.rejectSecond = (
    await reject(db, I2, before.rejectSecondId as string)
  ).error;

  invitesBefore = await fingerprint(db);
  fnsBefore = await fnFingerprint(db);
  policiesBefore = JSON.stringify(
    await db.query(
      `SELECT polname, polcmd::text, pg_get_expr(polqual, polrelid) q FROM pg_policy WHERE polrelid = 'public.shop_invites'::regclass ORDER BY 1`,
    ),
  );

  await db.exec(readMigration(MIGRATION).sql);
}, 180_000);
afterAll(async () => db?.close());

// ─── BEFORE: the findings were real ───────────────────────────────────────────
describe("before the migration (the old UNIQUE (shop_id, email, status))", () => {
  it("N2: the 1st and 2nd invitation to one e-mail work, the 3rd fails with a duplicate-key error", () => {
    expect(before.send1).toBeUndefined();
    expect(before.send2).toBeUndefined();
    expect(before.send3).toMatch(
      new RegExp(
        `duplicate key value violates unique constraint "${OLD_CONSTRAINT}"`,
      ),
    );
  });

  it("N1 root cause: expiring a pending invite next to an existing expired one violates the old constraint (the statement the original unguarded sweep ran)", () => {
    expect(before.sweepStatementError).toMatch(
      new RegExp(
        `duplicate key value violates unique constraint "${OLD_CONSTRAINT}"`,
      ),
    );
  });

  it("same family: accepting the same person twice into the same shop fails, and so does rejecting twice", () => {
    expect(before.acceptFirst).toBeUndefined();
    expect(before.acceptSecond).toMatch(new RegExp(OLD_CONSTRAINT));
    expect(before.rejectFirst).toBeUndefined();
    expect(before.rejectSecond).toMatch(new RegExp(OLD_CONSTRAINT));
  });
});

// ─── The migration changes the rule and nothing else ──────────────────────────
describe("what the migration changes", () => {
  it("replaces the 3-column constraint by ONE partial unique index on (shop_id, email) WHERE status = 'pending'", async () => {
    const c = await db.query(
      `SELECT 1 FROM pg_constraint WHERE conrelid = 'public.shop_invites'::regclass AND conname = '${OLD_CONSTRAINT}'`,
    );
    expect(c).toEqual([]);
    const u = await db.query<{ name: string; def: string }>(
      `SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.shop_invites'::regclass AND i.indisunique AND NOT i.indisprimary`,
    );
    expect(u.length).toBe(1);
    expect(u[0].name).toBe(INDEX);
    expect(u[0].def).toMatch(
      /USING btree \(shop_id, email\) WHERE \(status = 'pending'/,
    );
  });

  it("deletes and rewrites NOTHING: every invitation row (all statuses) is byte-identical to before", async () => {
    expect(await fingerprint(db)).toEqual(invitesBefore);
    expect(invitesBefore.n).toBe(12); // y@ x2, the S2 history x6, i1@ x2, i2@ x2
  });

  it("changes no function (bodies, ACLs, search_path) and no policy", async () => {
    expect(await fnFingerprint(db)).toEqual(fnsBefore);
    expect(
      JSON.stringify(
        await db.query(
          `SELECT polname, polcmd::text, pg_get_expr(polqual, polrelid) q FROM pg_policy WHERE polrelid = 'public.shop_invites'::regclass ORDER BY 1`,
        ),
      ),
    ).toBe(policiesBefore);
  });

  it("keeps the other indexes of the table", async () => {
    const names = (
      await db.query<{ n: string }>(
        `SELECT indexname AS n FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'shop_invites' ORDER BY 1`,
      )
    ).map((r) => r.n);
    expect(names).toEqual(
      expect.arrayContaining([
        "idx_shop_invites_email",
        "idx_shop_invites_shop_id",
        "shop_invites_pkey",
        INDEX,
      ]),
    );
  });
});

// ─── N2 ───────────────────────────────────────────────────────────────────────
describe("create_shop_invite: first, second, third and later invitations (N2)", () => {
  it("the first invitation to a fresh e-mail works and is the only pending one", async () => {
    const r = await invite(db, OWNER, S4, "fresh@example.test");
    expect(r.error).toBeUndefined();
    expect(
      (await rows(db, S4, "fresh@example.test")).map((x) => x.status),
    ).toEqual(["pending"]);
  });

  it("a second invitation after the first expired by time works (the old row becomes expired, the new one is pending)", async () => {
    await db.exec(
      `UPDATE public.shop_invites SET expires_at = now() - interval '1 hour', created_at = now() - interval '8 days' WHERE shop_id = '${S4}' AND email = 'fresh@example.test'`,
    );
    const r = await invite(db, OWNER, S4, "fresh@example.test");
    expect(r.error).toBeUndefined();
    expect(
      (await rows(db, S4, "fresh@example.test")).map((x) => x.status).sort(),
    ).toEqual(["expired", "pending"]);
  });

  it("the third invitation, which used to fail, and every later one work; exactly one stays pending and nothing is deleted", async () => {
    const before3 = await rows(db, S1, "y@example.test"); // 1 expired + 1 pending from the BEFORE phase
    expect(before3.map((x) => x.status).sort()).toEqual(["expired", "pending"]);
    const ids = new Set(before3.map((x) => x.id));
    for (let i = 3; i <= 8; i++) {
      const r = await invite(db, OWNER, S1, "y@example.test");
      expect(r.error, `invitation #${i}`).toBeUndefined();
      ids.add(r.rows![0].id);
    }
    const all = await rows(db, S1, "y@example.test");
    expect(all.length).toBe(8);
    expect(all.filter((x) => x.status === "pending").length).toBe(1);
    expect(all.filter((x) => x.status === "expired").length).toBe(7);
    expect(new Set(all.map((x) => x.id))).toEqual(ids); // every historical row (including the two from before) is still there
  });

  it("the pending row is always the newest one", async () => {
    const all = await rows(db, S1, "y@example.test");
    expect(all[all.length - 1].status).toBe("pending");
  });
});

// ─── The rule that remains ────────────────────────────────────────────────────
describe("what is still enforced, and what is now allowed", () => {
  it("a second PENDING invitation for the same shop and e-mail is refused (23505, the new index)", async () => {
    const err = await db.tryExec(
      `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status) VALUES ('${S1}', '${OWNER}', 'y@example.test', 'staff', 'pending')`,
    );
    expect(err).toMatch(
      new RegExp(`duplicate key value violates unique constraint "${INDEX}"`),
    );
  });

  it("multiple EXPIRED (and accepted / rejected) rows for the same shop and e-mail are allowed", async () => {
    for (const status of [
      "expired",
      "expired",
      "expired",
      "rejected",
      "rejected",
      "accepted",
      "accepted",
    ]) {
      expect(
        await db.tryExec(
          `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status) VALUES ('${S4}', '${OWNER}', 'many@example.test', 'staff', '${status}')`,
        ),
        status,
      ).toBeNull();
    }
    expect((await rows(db, S4, "many@example.test")).length).toBe(7);
    // ...and one pending next to all of them
    expect(
      await db.tryExec(
        `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status) VALUES ('${S4}', '${OWNER}', 'many@example.test', 'staff', 'pending')`,
      ),
    ).toBeNull();
  });

  it("two different shops can invite the same e-mail at the same time; resending in one does not touch the other", async () => {
    expect(
      (await invite(db, OWNER, S4, "shared@example.test")).error,
    ).toBeUndefined();
    expect(
      (await invite(db, OWNER2, S5, "shared@example.test")).error,
    ).toBeUndefined();
    expect(
      await count(db, "email = 'shared@example.test' AND status = 'pending'"),
    ).toBe(2);
    for (let i = 0; i < 3; i++)
      expect(
        (await invite(db, OWNER, S4, "shared@example.test")).error,
      ).toBeUndefined();
    expect(
      (await rows(db, S5, "shared@example.test")).map((x) => x.status),
    ).toEqual(["pending"]);
    expect(
      (await rows(db, S4, "shared@example.test")).filter(
        (x) => x.status === "pending",
      ).length,
    ).toBe(1);
  });

  it("many pending invitations for DIFFERENT e-mails in one shop are fine", async () => {
    for (let i = 0; i < 10; i++)
      expect(
        (await invite(db, OWNER, S4, `p${i}@example.test`)).error,
      ).toBeUndefined();
    expect(
      await count(
        db,
        `shop_id = '${S4}' AND status = 'pending' AND email LIKE 'p%@example.test'`,
      ),
    ).toBe(10);
  });

  it("the old failures of the same family are gone: accept twice and reject twice", async () => {
    // the pending rows left by the BEFORE phase are valid invitations
    expect(
      (await accept(db, I1, before.secondInviteId as string)).error,
    ).toBeUndefined();
    expect(
      (await rows(db, S3, "i1@example.test")).map((x) => x.status),
    ).toEqual(["accepted", "accepted"]);
    expect(
      (await reject(db, I2, before.rejectSecondId as string)).error,
    ).toBeUndefined();
    expect(
      (await rows(db, S3, "i2@example.test")).map((x) => x.status),
    ).toEqual(["rejected", "rejected"]);
    // and once more from scratch: invite -> reject -> invite -> reject -> invite -> accept
    for (let i = 0; i < 2; i++) {
      const r = await invite(db, OWNER, S3, "i3@example.test");
      expect((await reject(db, I3, r.rows![0].id)).error).toBeUndefined();
    }
    const last = await invite(db, OWNER, S3, "i3@example.test");
    expect((await accept(db, I3, last.rows![0].id)).error).toBeUndefined();
    expect(
      (await rows(db, S3, "i3@example.test")).map((x) => x.status),
    ).toEqual(["rejected", "rejected", "accepted"]);
  });

  it.todo(
    "two simultaneous create_shop_invite calls for the same (shop, e-mail): one wins, the other gets 23505 (needs two connections; PGlite has one)",
  );
});

// ─── N1 ───────────────────────────────────────────────────────────────────────
describe("prune_old_data: expiring a pending invite next to an existing expired one (N1), and the rest of the weekly job", () => {
  it("completes, expires the pending invite, and performs ALL its other cleanup in the same run", async () => {
    await db.asAdmin();
    const exp = await count(db, "status = 'pending' AND expires_at < now()");
    expect(exp).toBeGreaterThanOrEqual(1);
    expect(
      await rows(db, S2, "e@example.test").then((r) =>
        r.map((x) => x.status).sort(),
      ),
    ).toEqual(["expired", "pending"]);
    const expectDeleted = await count(
      db,
      "status IN ('expired', 'rejected') AND created_at < now() - interval '90 days'",
    );
    expect(expectDeleted).toBe(2); // old-exp and old-rej

    const r = await prune(db);
    expect(r.error).toBeUndefined();
    const res = r.rows![0].r;
    expect(res.invites_expired).toBe(exp);
    expect(res.invites_deleted).toBe(2);
    expect(res.audit_logs_deleted).toBeGreaterThanOrEqual(1);
    expect(res.sync_queue_deleted).toBe(1);

    // the colliding pair: both rows exist, both expired now (history kept)
    expect((await rows(db, S2, "e@example.test")).map((x) => x.status)).toEqual(
      ["expired", "expired"],
    );
    // other tasks happened
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.audit_logs WHERE event_type = 'old-audit'",
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.audit_logs WHERE event_type = 'recent-audit'",
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.sync_queue WHERE created_at < now() - interval '90 days'",
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.sync_queue",
        )
      ).n,
    ).toBe(1);
    // old accepted history and recent expired rows are NOT deleted
    expect(
      await count(
        db,
        "email IN ('old-acc@example.test', 'new-exp@example.test')",
      ),
    ).toBe(2);
    expect(
      await count(
        db,
        "email IN ('old-exp@example.test', 'old-rej@example.test')",
      ),
    ).toBe(0);
  });

  it("is repeatable: the next run expires nothing and does not fail", async () => {
    const r = await prune(db);
    expect(r.error).toBeUndefined();
    expect(r.rows![0].r.invites_expired).toBe(0);
  });

  it("a pending invite that expires while SEVERAL expired rows already exist for the same shop and e-mail is also fine", async () => {
    for (let i = 0; i < 3; i++) {
      await db.exec(`INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
        ('${S2}', '${OWNER}', 'multi@example.test', 'staff', 'expired', now() - interval '${5 + i} days', now() - interval '${12 + i} days')`);
    }
    await db.exec(`INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
      ('${S2}', '${OWNER}', 'multi@example.test', 'staff', 'pending', now() - interval '1 hour', now() - interval '8 days')`);
    const r = await prune(db);
    expect(r.error).toBeUndefined();
    expect(
      (await rows(db, S2, "multi@example.test")).map((x) => x.status),
    ).toEqual(["expired", "expired", "expired", "expired"]);
  });
});

// ─── the migration file ───────────────────────────────────────────────────────
describe("the migration file", () => {
  it("is idempotent (a second run changes nothing)", async () => {
    const f1 = await fingerprint(db);
    await db.exec(readMigration(MIGRATION).sql);
    expect(await fingerprint(db)).toEqual(f1);
    const u = await db.query(
      `SELECT 1 FROM pg_index WHERE indrelid = 'public.shop_invites'::regclass AND indisunique AND NOT indisprimary`,
    );
    expect(u.length).toBe(1);
  });

  it("is atomic: a failure before COMMIT leaves the old constraint in place and no new index", async () => {
    const f = await fullChainDb({ before: MIGRATION });
    try {
      expect(
        await f.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/);
      const s = await f.one<{ c: number; i: number }>(
        `SELECT (SELECT count(*)::int FROM pg_constraint WHERE conname = '${OLD_CONSTRAINT}') AS c,
                (SELECT count(*)::int FROM pg_indexes WHERE indexname = '${INDEX}') AS i`,
      );
      expect(s).toEqual({ c: 1, i: 0 });
    } finally {
      await f.close();
    }
  });

  it("refuses (changing nothing, deleting nothing) when the old constraint is not the 020 definition", async () => {
    const f = await fullChainDb({ before: MIGRATION });
    try {
      await f.exec(
        `ALTER TABLE public.shop_invites DROP CONSTRAINT ${OLD_CONSTRAINT}; ALTER TABLE public.shop_invites ADD CONSTRAINT ${OLD_CONSTRAINT} UNIQUE (shop_id, email)`,
      );
      expect(await f.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: constraint .* is UNIQUE \(shop_id, email\), not the 020 definition/,
      );
      expect(
        (
          await f.one<{ i: number }>(
            `SELECT count(*)::int AS i FROM pg_indexes WHERE indexname = '${INDEX}'`,
          )
        ).i,
      ).toBe(0);
    } finally {
      await f.close();
    }
  });

  it("refuses when another unique rule exists on the table, or the target index has another definition", async () => {
    const f = await fullChainDb({ before: MIGRATION });
    try {
      await f.exec(
        "CREATE UNIQUE INDEX zz_other_rule ON public.shop_invites (shop_id, created_at)",
      );
      expect(await f.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: shop_invites has 1 other unique rule/,
      );
      await f.exec("DROP INDEX zz_other_rule");
      await f.exec(
        `CREATE UNIQUE INDEX ${INDEX} ON public.shop_invites (shop_id, email, role)`,
      );
      expect(await f.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: index .* exists with another definition/,
      );
    } finally {
      await f.close();
    }
  });

  it("refuses, deleting nothing, when duplicate PENDING invitations already exist (the old rule had been removed by hand)", async () => {
    const f = await fullChainDb({ before: MIGRATION });
    try {
      await seedUsers(f, [[OWNER, "owner@example.test"]]);
      await f.exec(`INSERT INTO public.shops (id, name) VALUES ('${S1}', 'S'); ALTER TABLE public.shop_invites DROP CONSTRAINT ${OLD_CONSTRAINT};
        INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, status) VALUES ('${S1}', '${OWNER}', 'dup@example.test', 'staff', 'pending'), ('${S1}', '${OWNER}', 'dup@example.test', 'staff', 'pending')`);
      const h = await fingerprint(f);
      expect(await f.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: 1 \(shop, e-mail\) pair\(s\) already have more than one PENDING invitation; resolve them by hand/,
      );
      expect(await fingerprint(f)).toEqual(h);
      expect(
        (
          await f.one<{ i: number }>(
            `SELECT count(*)::int AS i FROM pg_indexes WHERE indexname = '${INDEX}'`,
          )
        ).i,
      ).toBe(0);
    } finally {
      await f.close();
    }
  });
});
