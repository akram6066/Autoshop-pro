/**
 * 20261204100000_revoke_maintain_from_client_roles.sql on PostgreSQL 16 (PGlite).
 *
 * The MAINTAIN privilege exists only from PostgreSQL 17. On an older server the
 * migration must (a) not fail, and (b) change nothing: naming MAINTAIN there is a
 * syntax error, which is why the REVOKE runs through EXECUTE behind a
 * server_version_num gate. This proves the gate on the version PGlite ships.
 *
 * The PostgreSQL 17 behaviour (the revoke itself, service_role untouched,
 * idempotency, the future-table proposal) is tested on a real server in
 * tests/docker/maintain.docker.test.ts (npm run test:docker).
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestDb } from "./harness";
import { chainSql, fullChainDb } from "./fullChain";

const MIGRATION = "20261204100000_revoke_maintain_from_client_roles.sql";

let db: TestDb;
const aclSnapshot = async () => {
  await db.asAdmin();
  return db.query<{ relname: string; relacl: string | null }>(
    `SELECT c.relname, c.relacl::text AS relacl FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','m') ORDER BY 1`,
  );
};

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
}, 300_000);
afterAll(async () => db?.close());

describe("on PostgreSQL < 17 the migration is a safe no-op", () => {
  it("this server really is older than 17 (so the gate is what is being tested)", async () => {
    await db.asAdmin();
    const [r] = await db.query<{ v: string }>(
      "SELECT current_setting('server_version_num') AS v",
    );
    expect(Number(r.v)).toBeLessThan(170000);
  });

  it("applies without error and changes no privilege on any table, partitioned table or materialized view", async () => {
    const before = await aclSnapshot();
    expect(before.length).toBeGreaterThan(40);
    await db.asAdmin();
    await expect(db.exec(chainSql(MIGRATION))).resolves.not.toThrow();
    expect(await aclSnapshot()).toEqual(before);
  });

  it("is idempotent", async () => {
    const before = await aclSnapshot();
    await db.asAdmin();
    await db.exec(chainSql(MIGRATION));
    await db.exec(chainSql(MIGRATION));
    expect(await aclSnapshot()).toEqual(before);
  });

  it("the keyword is only ever executed dynamically (a static MAINTAIN would be a syntax error on PostgreSQL 16)", async () => {
    await db.asAdmin();
    // If the statement were static this very file could not have been applied above.
    await expect(
      db.exec("REVOKE MAINTAIN ON TABLE public.products FROM anon"),
    ).rejects.toThrow(/syntax|unrecognized privilege/i);
  });
});
