/**
 * Phase 4 review F2: expired invitations are hidden from the invitee by the
 * database (20261126133000_invitee_sees_only_unexpired_invites.sql), with no device
 * clock and no scheduled job involved.
 *
 * The invitee query is exactly what src/hooks/useTeam.ts sends:
 *   SELECT * FROM shop_invites WHERE status = 'pending' AND email = <my e-mail>
 * (PostgREST adds the shops embed; not reproducible on PGlite, see limits).
 *
 * Limits: this is the RLS policy on the full chain (PGlite, JWT claims set with
 * set_config), NOT an integration test through PostgREST / Supabase. The unit test
 * for useInvites mocks the query builder.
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

const MIGRATION = "20261126133000_invitee_sees_only_unexpired_invites.sql";
const OWNER = ID(9801),
  INVITEE = ID(9802),
  OTHER = ID(9803),
  STAFF = ID(9804);
const SHOPS = Array.from({ length: 8 }, (_, i) => ID(9810 + i));
const LIVE = ID(9820),
  EXPIRED = ID(9821),
  LEGACY_OLD = ID(9822),
  EXTENDED = ID(9823),
  ACCEPTED = ID(9824),
  FOR_OTHER = ID(9825),
  JUST_LIVE = ID(9826),
  JUST_EXPIRED = ID(9827);

const APP_QUERY =
  "SELECT * FROM public.shop_invites WHERE status = 'pending' AND email = $1 ORDER BY id";
const ids = (r: { rows?: Array<Record<string, unknown>> }) =>
  (r.rows ?? []).map((x) => x.id as string);

let db: TestDb;
let beforeIds: string[];
let beforeCols: string[];

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [OWNER, "owner@example.test"],
    [INVITEE, "invitee@example.test"],
    [OTHER, "other@example.test"],
    [STAFF, "staff@example.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id, name) SELECT s, 'Shop ' || s FROM unnest(ARRAY[${SHOPS.map((x) => "'" + x + "'::uuid").join(",")}]) s;
    UPDATE public.shops SET plan = 'pro';
    INSERT INTO public.shop_members (shop_id, user_id, role) SELECT s, '${OWNER}', 'owner' FROM unnest(ARRAY[${SHOPS.map((x) => "'" + x + "'::uuid").join(",")}]) s;
    INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOPS[0]}', '${STAFF}', 'staff');
    INSERT INTO public.shop_invites (id, shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
      ('${LIVE}',         '${SHOPS[0]}', '${OWNER}', 'invitee@example.test', 'staff', 'pending',  now() + interval '6 days',   now()),
      ('${EXPIRED}',      '${SHOPS[1]}', '${OWNER}', 'invitee@example.test', 'staff', 'pending',  now() - interval '1 day',    now() - interval '8 days'),
      -- legacy: created long ago, expiry = created_at + 7 days (the 057 backfill rule)
      ('${LEGACY_OLD}',   '${SHOPS[2]}', '${OWNER}', 'invitee@example.test', 'staff', 'pending',  now() - interval '23 days',  now() - interval '30 days'),
      -- an owner/admin extended it: old but still valid
      ('${EXTENDED}',     '${SHOPS[3]}', '${OWNER}', 'invitee@example.test', 'staff', 'pending',  now() + interval '30 days',  now() - interval '30 days'),
      ('${ACCEPTED}',     '${SHOPS[4]}', '${OWNER}', 'invitee@example.test', 'staff', 'accepted', now() + interval '3 days',   now()),
      ('${FOR_OTHER}',    '${SHOPS[5]}', '${OWNER}', 'someone@example.test', 'staff', 'pending',  now() + interval '3 days',   now()),
      ('${JUST_LIVE}',    '${SHOPS[6]}', '${OWNER}', 'invitee@example.test', 'staff', 'pending',  now() + interval '1 minute', now()),
      ('${JUST_EXPIRED}', '${SHOPS[7]}', '${OWNER}', 'invitee@example.test', 'staff', 'pending',  now() - interval '1 second', now() - interval '7 days');`);
  const r = await runAs(db, "authenticated", INVITEE, APP_QUERY, [
    "invitee@example.test",
  ]);
  beforeIds = ids(r);
  beforeCols = Object.keys(r.rows![0]).sort();
  await db.exec(readMigration(MIGRATION).sql);
}, 120_000);
afterAll(async () => db?.close());

describe("before the migration", () => {
  it("the invitee's list contained expired and legacy-expired invites (with an Accept button that can never work)", () => {
    expect(beforeIds).toEqual(
      expect.arrayContaining([
        LIVE,
        EXPIRED,
        LEGACY_OLD,
        EXTENDED,
        JUST_LIVE,
        JUST_EXPIRED,
      ]),
    );
    expect(beforeIds.length).toBe(6);
  });
});

describe("after the migration: valid, expired and legacy invitations", () => {
  it("the same app query returns only invitations that have not expired", async () => {
    const r = await runAs(db, "authenticated", INVITEE, APP_QUERY, [
      "invitee@example.test",
    ]);
    expect(ids(r).sort()).toEqual([EXTENDED, JUST_LIVE, LIVE].sort());
  });

  it("expired and legacy-expired invitations are hidden; the boundary is the database clock (-1s hidden, +1min shown)", async () => {
    const r = await runAs(db, "authenticated", INVITEE, APP_QUERY, [
      "invitee@example.test",
    ]);
    for (const hidden of [EXPIRED, LEGACY_OLD, JUST_EXPIRED])
      expect(ids(r)).not.toContain(hidden);
    for (const shown of [JUST_LIVE, EXTENDED]) expect(ids(r)).toContain(shown);
  });

  it("the response contract is unchanged: same columns as before", async () => {
    const r = await runAs(db, "authenticated", INVITEE, APP_QUERY, [
      "invitee@example.test",
    ]);
    expect(Object.keys(r.rows![0]).sort()).toEqual(beforeCols);
    expect(beforeCols).toEqual(
      expect.arrayContaining([
        "id",
        "shop_id",
        "email",
        "role",
        "status",
        "created_at",
        "expires_at",
      ]),
    );
  });

  it("no NULL / legacy expiry exists: the column is NOT NULL, so there is nothing to special-case", async () => {
    const r = await db.tryExec(
      `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role, expires_at) VALUES ('${SHOPS[0]}', '${OWNER}', 'n@example.test', 'staff', NULL)`,
    );
    expect(r).toMatch(/null value in column "expires_at"/);
  });

  it("an invitation filtered by e-mail never leaks to another user, to anon, or by guessing the e-mail", async () => {
    expect(
      ids(
        await runAs(db, "authenticated", OTHER, APP_QUERY, [
          "invitee@example.test",
        ]),
      ),
    ).toEqual([]);
    expect(
      ids(
        await runAs(
          db,
          "authenticated",
          OTHER,
          "SELECT * FROM public.shop_invites ORDER BY id",
        ),
      ),
    ).toEqual([]);
    expect(
      ids(await runAs(db, "anon", null, APP_QUERY, ["invitee@example.test"])),
    ).toEqual([]);
    expect(
      ids(
        await runAs(
          db,
          "authenticated",
          STAFF,
          "SELECT * FROM public.shop_invites",
        ),
      ),
    ).toEqual([]);
  });

  it("the invitee sees nothing else of expired invites even without the app's filters", async () => {
    const r = await runAs(
      db,
      "authenticated",
      INVITEE,
      "SELECT id FROM public.shop_invites ORDER BY id",
    );
    expect(ids(r).sort()).toEqual([ACCEPTED, EXTENDED, JUST_LIVE, LIVE].sort());
  });

  it("the shop OWNER still sees every invite of the shop, expired ones included", async () => {
    const r = await runAs(
      db,
      "authenticated",
      OWNER,
      "SELECT id FROM public.shop_invites",
    );
    expect(ids(r).length).toBe(8);
    expect(ids(r)).toEqual(
      expect.arrayContaining([EXPIRED, LEGACY_OLD, JUST_EXPIRED]),
    );
  });
});

describe("the invitation workflow is unchanged", () => {
  it("a valid invite is accepted (accept_shop_invite is SECURITY DEFINER and unaffected by the policy)", async () => {
    const r = await runAs(
      db,
      "authenticated",
      INVITEE,
      "SELECT public.accept_shop_invite($1) AS r",
      [LIVE],
    );
    expect(r.error).toBeUndefined();
    const m = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.shop_members WHERE user_id = '${INVITEE}'`,
    );
    expect(m.n).toBe(1);
  });

  it("an expired invite, even though hidden, is still refused with the same message and creates no membership", async () => {
    await db.exec(
      `DELETE FROM public.shop_members WHERE user_id = '${INVITEE}'`,
    );
    const r = await runAs(
      db,
      "authenticated",
      INVITEE,
      "SELECT public.accept_shop_invite($1) AS r",
      [EXPIRED],
    );
    expect(r.error).toMatch(
      /This invite has expired\. Ask the shop owner to send a new one\./,
    );
    expect(r.code).toBe("P0001");
    const m = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.shop_members WHERE user_id = '${INVITEE}'`,
    );
    expect(m.n).toBe(0);
  });

  it("reject_shop_invite on a visible pending invite still works", async () => {
    expect(
      (
        await runAs(
          db,
          "authenticated",
          INVITEE,
          "SELECT public.reject_shop_invite($1) AS r",
          [EXTENDED],
        )
      ).error,
    ).toBeUndefined();
    const s = await db.one<{ status: string }>(
      `SELECT status::text FROM public.shop_invites WHERE id = '${EXTENDED}'`,
    );
    expect(s.status).toBe("rejected");
  });
});

describe("policy scope and the migration file", () => {
  it("only the invitee policy changed: same policy set, same command, still PUBLIC role", async () => {
    const rows = await db.query<{
      polname: string;
      cmd: string;
      roles: string;
    }>(
      `SELECT polname, polcmd::text AS cmd, polroles::text AS roles FROM pg_policy WHERE polrelid = 'public.shop_invites'::regclass ORDER BY 1`,
    );
    expect(rows).toEqual([
      { polname: "owners can view shop invites", cmd: "r", roles: "{0}" },
      { polname: "users can view own invites", cmd: "r", roles: "{0}" },
    ]);
    const q = await db.one<{ q: string }>(
      `SELECT pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polname = 'users can view own invites'`,
    );
    expect(q.q).toMatch(/expires_at > now\(\)/);
    expect(q.q).toMatch(/jwt\(\)/);
  });

  it("is idempotent", async () => {
    await db.exec(readMigration(MIGRATION).sql);
    expect(
      ids(
        await runAs(
          db,
          "authenticated",
          INVITEE,
          "SELECT id FROM public.shop_invites WHERE status = 'pending'",
        ),
      ).includes(EXPIRED),
    ).toBe(false);
  });

  it("is atomic and refuses an unexpected policy", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/);
      const q = await fresh.one<{ q: string }>(
        `SELECT pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polname = 'users can view own invites'`,
      );
      expect(q.q).not.toMatch(/expires_at/);
      await fresh.exec(`DROP POLICY "users can view own invites" ON public.shop_invites;
                        CREATE POLICY "users can view own invites" ON public.shop_invites FOR SELECT USING (true)`);
      expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: policy "users can view own invites" is not the jwt-email definition/,
      );
      await fresh.exec(
        `DROP POLICY "users can view own invites" ON public.shop_invites`,
      );
      expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: policy "users can view own invites" on shop_invites does not exist/,
      );
    } finally {
      await fresh.close();
    }
  });
});
