/**
 * Invite expiry (20261126131000_expire_stale_invites_in_prune.sql).
 *
 * Proves, on the full chain:
 *   1. BEFORE: a failed accept of an expired invite does NOT persist
 *      status = 'expired' (the RAISE rolls the UPDATE back): the row stays 'pending'.
 *   2. An expired invite can never be accepted (before and after), creates no
 *      membership, and keeps the exact error contract the Invites screen shows.
 *   3. AFTER: the weekly prune_old_data() job expires stale pending invites,
 *      reports "invites_expired", leaves live invites alone, keeps its old keys,
 *      and is still callable only by service_role.
 *   4. A live invite is still accepted normally.
 *
 * Runs on the FULL migration chain (PGlite). Not a production check.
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

const MIGRATION = "20261126131000_expire_stale_invites_in_prune.sql";
const OWNER = ID(9601),
  INVITEE = ID(9602),
  INVITEE2 = ID(9603),
  OTHER = ID(9604);
const SHOP = ID(9610);
const INV_EXPIRED = ID(9620),
  INV_LIVE = ID(9621),
  INV_OLD = ID(9622),
  INV_EXPIRED_LATE = ID(9623);

const ACCEPT = "SELECT public.accept_shop_invite($1) AS r";
const status = async (db: TestDb, id: string): Promise<string | null> => {
  await db.asAdmin();
  const rows = await db.query<{ s: string | null }>(
    `SELECT status::text AS s FROM public.shop_invites WHERE id = '${id}'`,
  );
  return rows.length ? rows[0].s : null;
};
const members = async (db: TestDb, uid: string) =>
  (
    await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.shop_members WHERE user_id = '${uid}'`,
    )
  ).n;

let db: TestDb;
let beforeAccept: { error?: string; code?: string };
let statusAfterFailedAccept: string | null;

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [OWNER, "owner@example.test"],
    [INVITEE, "invitee@example.test"],
    [INVITEE2, "invitee2@example.test"],
    [OTHER, "other@example.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id, name) VALUES ('${SHOP}', 'Shop');
    UPDATE public.shops SET plan = 'pro' WHERE id = '${SHOP}';
    INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP}', '${OWNER}', 'owner');
    INSERT INTO public.shop_invites (id, shop_id, inviter_id, email, role, status, expires_at, created_at) VALUES
      ('${INV_EXPIRED}',      '${SHOP}', '${OWNER}', 'invitee@example.test',  'staff', 'pending', now() - interval '1 day', now() - interval '8 days'),
      ('${INV_LIVE}',         '${SHOP}', '${OWNER}', 'invitee2@example.test', 'staff', 'pending', now() + interval '6 days', now()),
      ('${INV_OLD}',          '${SHOP}', '${OWNER}', 'old@example.test',      'staff', 'pending', now() - interval '99 days', now() - interval '100 days'),
      ('${INV_EXPIRED_LATE}', '${SHOP}', '${OWNER}', 'other@example.test',    'staff', 'pending', now() - interval '1 hour', now() - interval '7 days');`);
  beforeAccept = await runAs(db, "authenticated", INVITEE, ACCEPT, [
    INV_EXPIRED,
  ]);
  statusAfterFailedAccept = await status(db, INV_EXPIRED);
  await db.exec(readMigration(MIGRATION).sql);
}, 120_000);
afterAll(async () => db?.close());

describe("accept_shop_invite and an expired invite (current behaviour, unchanged)", () => {
  it("is refused with the documented message and SQLSTATE P0001", () => {
    expect(beforeAccept.error).toMatch(
      /This invite has expired\. Ask the shop owner to send a new one\./,
    );
    expect(beforeAccept.code).toBe("P0001");
  });

  it("CONFIRMED: the status UPDATE inside the failing call is rolled back, the row stays 'pending'", () => {
    expect(statusAfterFailedAccept).toBe("pending");
  });

  it("creates no membership and still cannot be accepted after the migration", async () => {
    expect(await members(db, INVITEE)).toBe(0);
    const again = await runAs(db, "authenticated", INVITEE, ACCEPT, [
      INV_EXPIRED,
    ]);
    expect(again.error).toMatch(/has expired/);
    expect(await members(db, INVITEE)).toBe(0);
  });

  it("another user cannot use someone else's expired invite either (expiry is checked before the e-mail)", async () => {
    const r = await runAs(db, "authenticated", OTHER, ACCEPT, [INV_EXPIRED]);
    expect(r.error).toMatch(/has expired/);
    expect(await members(db, OTHER)).toBe(0);
  });

  it("a live invite is still accepted normally", async () => {
    const r = await runAs(db, "authenticated", INVITEE2, ACCEPT, [INV_LIVE]);
    expect(r.error).toBeUndefined();
    expect(await members(db, INVITEE2)).toBe(1);
    expect(await status(db, INV_LIVE)).toBe("accepted");
  });
});

describe("prune_old_data() brings the stored state up to date", () => {
  let result: Record<string, unknown>;

  it("marks every pending invite past expires_at as expired and reports the count", async () => {
    const r = await runAs<{ r: Record<string, unknown> }>(
      db,
      "service_role",
      null,
      "SELECT public.prune_old_data() AS r",
    );
    expect(r.error).toBeUndefined();
    result = r.rows![0].r;
    expect(result.invites_expired).toBe(3); // INV_EXPIRED, INV_OLD, INV_EXPIRED_LATE
    expect(await status(db, INV_EXPIRED)).toBe("expired");
    expect(await status(db, INV_EXPIRED_LATE)).toBe("expired");
  });

  it("keeps the previous result keys", () => {
    for (const k of [
      "audit_logs_deleted",
      "sync_queue_deleted",
      "invites_deleted",
      "pruned_at",
    ])
      expect(result).toHaveProperty(k);
  });

  it("deletes expired invites older than 90 days in the same run (they were expired first)", async () => {
    expect(result.invites_deleted).toBe(1);
    expect(await status(db, INV_OLD)).toBeNull();
  });

  it("an expired invite now reads as no longer pending (and still creates no membership)", async () => {
    const r = await runAs(db, "authenticated", INVITEE, ACCEPT, [INV_EXPIRED]);
    expect(r.error).toMatch(/not found or no longer pending/);
    expect(await members(db, INVITEE)).toBe(0);
  });

  it("is idempotent: a second run expires nothing new", async () => {
    const r = await runAs<{ r: Record<string, unknown> }>(
      db,
      "service_role",
      null,
      "SELECT public.prune_old_data() AS r",
    );
    expect(r.rows![0].r.invites_expired).toBe(0);
  });

  it("the invitee's Invites list (status = pending AND not past expires_at) is empty", async () => {
    const r = await runAs(
      db,
      "authenticated",
      INVITEE,
      `SELECT id FROM public.shop_invites WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > now())`,
    );
    expect(r.rows).toEqual([]);
  });
});

describe("privileges and definition", () => {
  it("prune_old_data is still service_role only", async () => {
    for (const [role, uid] of [
      ["anon", null],
      ["authenticated", OWNER],
    ] as const) {
      expect(
        (await runAs(db, role, uid, "SELECT public.prune_old_data() AS r"))
          .error,
        role,
      ).toMatch(/permission denied for function prune_old_data/);
    }
    const f = await db.one<{ definer: boolean; cfg: string[] }>(
      `SELECT prosecdef AS definer, proconfig AS cfg FROM pg_proc WHERE oid = 'public.prune_old_data()'::regprocedure`,
    );
    expect(f).toEqual({ definer: true, cfg: ["search_path=public, pg_temp"] });
  });

  it("accept_shop_invite itself is untouched by this migration", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      const a = await fresh.one<{ m: string }>(
        `SELECT md5(prosrc) m FROM pg_proc WHERE oid = 'public.accept_shop_invite(uuid)'::regprocedure`,
      );
      const b = await db.one<{ m: string }>(
        `SELECT md5(prosrc) m FROM pg_proc WHERE oid = 'public.accept_shop_invite(uuid)'::regprocedure`,
      );
      expect(b.m).toBe(a.m);
    } finally {
      await fresh.close();
    }
  });
});

describe("the migration file", () => {
  it("is atomic and refuses an unknown definition", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/);
      const has = await fresh.one<{ n: boolean }>(
        `SELECT position('invites_expired' IN prosrc) > 0 AS n FROM pg_proc WHERE oid = 'public.prune_old_data()'::regprocedure`,
      );
      expect(has.n).toBe(false);
      await fresh.exec(
        `CREATE OR REPLACE FUNCTION public.prune_old_data() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`,
      );
      expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: prune_old_data is not the 042\/057 definition/,
      );
    } finally {
      await fresh.close();
    }
  });
});
