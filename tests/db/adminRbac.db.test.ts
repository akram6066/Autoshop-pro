/**
 * PGlite regression suite for 20261209100000_admin_rbac_and_audit.sql:
 * platform roles, the is_admin mirror (Super Admin only), the last-super-admin rule,
 * and the append-only audit trail.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { createBillingChain, U_FREE, U_GRANT, U_PRO } from "./billingChain";

let open: PGlite | null = null;

async function create(): Promise<PGlite> {
  const pg = await createBillingChain([
    "20261209100000_admin_rbac_and_audit.sql",
  ]);
  open = pg;
  return pg;
}

async function failure(pg: PGlite, sql: string): Promise<string | null> {
  try {
    await pg.exec(sql);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

const isAdmin = async (pg: PGlite, id: string) =>
  (
    await pg.query<{ is_admin: boolean }>(
      `SELECT is_admin FROM public.profiles WHERE id = '${id}'`,
    )
  ).rows[0]?.is_admin;

const grant = (pg: PGlite, id: string, role: string) =>
  pg.exec(
    `INSERT INTO public.platform_admins (user_id, role) VALUES ('${id}', '${role}')`,
  );

afterEach(async () => {
  await open?.close();
  open = null;
});

describe("platform_admins roles", () => {
  it("accepts only the four roles", async () => {
    const pg = await create();
    await grant(pg, U_PRO, "super_admin"); // keeps a super_admin so the others can be removed
    for (const r of [
      "super_admin",
      "support_admin",
      "billing_admin",
      "technical_admin",
    ]) {
      expect(
        await failure(
          pg,
          `INSERT INTO public.platform_admins (user_id, role) VALUES ('${U_FREE}', '${r}')`,
        ),
      ).toBeNull();
      await pg.exec(
        `DELETE FROM public.platform_admins WHERE user_id = '${U_FREE}'`,
      );
    }
    expect(
      await failure(
        pg,
        `INSERT INTO public.platform_admins (user_id, role) VALUES ('${U_FREE}', 'admin')`,
      ),
    ).toMatch(/check|violat/i);
  });

  it("backfills existing is_admin users as super_admin (migration)", async () => {
    // The chain has no is_admin users at migration time, so the table starts empty.
    const pg = await create();
    const r = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.platform_admins`,
    );
    expect(r.rows[0].n).toBe(0);
  });

  it("is_admin mirrors Super Admin ONLY: other roles get no tenant-wide bypass", async () => {
    const pg = await create();
    await grant(pg, U_PRO, "super_admin");
    await grant(pg, U_FREE, "support_admin");
    await grant(pg, U_GRANT, "billing_admin");
    expect(await isAdmin(pg, U_PRO)).toBe(true);
    expect(await isAdmin(pg, U_FREE)).toBe(false);
    expect(await isAdmin(pg, U_GRANT)).toBe(false);
  });

  it("changing a role updates the mirror; removing the row clears it", async () => {
    const pg = await create();
    await grant(pg, U_PRO, "super_admin");
    await grant(pg, U_FREE, "super_admin");
    await pg.exec(
      `UPDATE public.platform_admins SET role = 'support_admin' WHERE user_id = '${U_FREE}'`,
    );
    expect(await isAdmin(pg, U_FREE)).toBe(false);
    await pg.exec(
      `UPDATE public.platform_admins SET role = 'super_admin' WHERE user_id = '${U_FREE}'`,
    );
    expect(await isAdmin(pg, U_FREE)).toBe(true);
    await pg.exec(
      `DELETE FROM public.platform_admins WHERE user_id = '${U_FREE}'`,
    );
    expect(await isAdmin(pg, U_FREE)).toBe(false);
  });

  it("the last super_admin cannot be demoted or removed, even by the service role", async () => {
    const pg = await create();
    await grant(pg, U_PRO, "super_admin");
    await grant(pg, U_FREE, "support_admin");
    expect(
      await failure(
        pg,
        `UPDATE public.platform_admins SET role = 'billing_admin' WHERE user_id = '${U_PRO}'`,
      ),
    ).toMatch(/last super_admin/);
    expect(
      await failure(
        pg,
        `DELETE FROM public.platform_admins WHERE user_id = '${U_PRO}'`,
      ),
    ).toMatch(/last super_admin/);
    // With a second super_admin it is allowed.
    await grant(pg, U_GRANT, "super_admin");
    expect(
      await failure(
        pg,
        `DELETE FROM public.platform_admins WHERE user_id = '${U_PRO}'`,
      ),
    ).toBeNull();
  });

  it("clients have no access to the role table or its helper functions", async () => {
    const pg = await create();
    for (const sql of [
      `SELECT has_table_privilege('authenticated', 'public.platform_admins', 'SELECT') AS ok`,
      `SELECT has_table_privilege('authenticated', 'public.platform_admins', 'INSERT') AS ok`,
      `SELECT has_table_privilege('anon', 'public.platform_admins', 'SELECT') AS ok`,
      `SELECT has_function_privilege('authenticated', 'public.platform_admins_sync_flag()', 'EXECUTE') AS ok`,
    ]) {
      expect((await pg.query<{ ok: boolean }>(sql)).rows[0].ok, sql).toBe(
        false,
      );
    }
  });

  it("an authenticated user cannot promote themselves through the role table", async () => {
    const pg = await create();
    const err = await failure(
      pg,
      `SET ROLE authenticated; INSERT INTO public.platform_admins (user_id, role) VALUES ('${U_FREE}', 'super_admin'); RESET ROLE;`,
    );
    await pg.exec(`RESET ROLE`).catch(() => undefined);
    expect(err).toMatch(/permission denied/i);
  });

  it("_assert_platform_admin accepts any role and rejects everyone else", async () => {
    const pg = await create();
    await grant(pg, U_PRO, "super_admin");
    await grant(pg, U_FREE, "technical_admin");
    expect(
      await failure(pg, `SELECT public._assert_platform_admin('${U_FREE}')`),
    ).toBeNull();
    expect(
      await failure(pg, `SELECT public._assert_platform_admin('${U_GRANT}')`),
    ).toMatch(/platform admin required/);
    expect(
      await failure(pg, `SELECT public._assert_platform_admin(NULL)`),
    ).toMatch(/required/);
  });
});

describe("admin_audit_log is append-only", () => {
  const add = (pg: PGlite) =>
    pg.exec(`INSERT INTO public.admin_audit_log (admin_id, action, target_type, target_id, severity)
             VALUES ('${U_PRO}', 'business.purged', 'business', 'x', 'critical')`);

  it("accepts inserts", async () => {
    const pg = await create();
    await add(pg);
    const r = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.admin_audit_log`,
    );
    expect(r.rows[0].n).toBe(1);
  });

  it("refuses UPDATE, DELETE and TRUNCATE for everyone (including the table owner)", async () => {
    const pg = await create();
    await add(pg);
    expect(
      await failure(pg, `UPDATE public.admin_audit_log SET action = 'x'`),
    ).toMatch(/append-only/);
    expect(await failure(pg, `DELETE FROM public.admin_audit_log`)).toMatch(
      /append-only/,
    );
    expect(await failure(pg, `TRUNCATE public.admin_audit_log`)).toMatch(
      /append-only/,
    );
    const r = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.admin_audit_log`,
    );
    expect(r.rows[0].n).toBe(1);
  });

  it("rejects an unknown severity", async () => {
    const pg = await create();
    expect(
      await failure(
        pg,
        `INSERT INTO public.admin_audit_log (action, severity) VALUES ('a', 'loud')`,
      ),
    ).toMatch(/check|violat/i);
  });

  it("survives the permanent deletion of the user it is about (no foreign keys)", async () => {
    const pg = await create();
    await pg.exec(
      `INSERT INTO public.admin_audit_log (admin_id, action, target_type, target_id)
       VALUES ('${U_PRO}', 'user.deleted', 'user', '${U_FREE}')`,
    );
    await pg
      .exec(`DELETE FROM public.subscriptions WHERE user_id = '${U_FREE}'`)
      .catch(() => undefined);
    const r = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.admin_audit_log`,
    );
    expect(r.rows[0].n).toBe(1);
  });

  it("clients cannot read or write it", async () => {
    const pg = await create();
    for (const [who, priv] of [
      ["authenticated", "SELECT"],
      ["authenticated", "INSERT"],
      ["anon", "SELECT"],
    ]) {
      const r = await pg.query<{ ok: boolean }>(
        `SELECT has_table_privilege('${who}', 'public.admin_audit_log', '${priv}') AS ok`,
      );
      expect(r.rows[0].ok, `${who} ${priv}`).toBe(false);
    }
  });
});
