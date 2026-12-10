/**
 * Helpers for the PostgreSQL 17 Docker integration harness (tests/docker).
 *
 * Everything talks to ONE disposable container through `docker exec ... psql`:
 * no network credentials, no npm database driver, and each call is its own
 * database session, which is what makes real concurrency tests possible (two
 * `sqlAsync` calls are two separate PostgreSQL backends).
 *
 * This is separate from the PGlite suites (tests/db). PGlite is PostgreSQL 16 in
 * WASM with ONE connection and hand-written Supabase stubs; this harness runs the
 * real PostgreSQL 17 build with the real Supabase roles and default privileges.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  CHAIN_DB,
  CONTAINER,
  CONTAINER_LABEL,
  KEEP_CONTAINER,
  PG_IMAGE_DIGEST,
  PG_IMAGE_REF,
  TEMPLATE_DB,
} from "./config";

export const REPO_ROOT = resolve(__dirname, "../..");
export const MIGRATIONS_DIR = resolve(REPO_ROOT, "supabase/migrations");
const PLATFORM_SQL = resolve(__dirname, "sql/platform_setup.sql");

// ─── results ──────────────────────────────────────────────────────────────────

export interface DbError {
  /** SQLSTATE, e.g. "23505". */
  code: string;
  message: string;
  /** PostgreSQL DETAIL (what the sync layer reads as `details`), or null. */
  detail: string | null;
}

export interface Result {
  ok: boolean;
  /** Rows as tab-split columns (psql -At). */
  rows: string[][];
  /** First column of the first row, or null. */
  value: string | null;
  error: DbError | null;
  stdout: string;
  stderr: string;
}

function parse(stdout: string, stderr: string, status: number | null): Result {
  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  const rows = lines.map((l) => l.split("\t"));
  let error: DbError | null = null;
  if (status !== 0) {
    const m = /ERROR:\s+([0-9A-Z]{5}):\s+([^\n\r]*)/.exec(stderr);
    const d = /DETAIL:\s+([^\n\r]*)/.exec(stderr);
    error = {
      code: m?.[1] ?? "XX000",
      message: (
        m?.[2] ??
        stderr.trim().split(/\r?\n/)[0] ??
        "psql failed"
      ).trim(),
      detail: d?.[1]?.trim() ?? null,
    };
  }
  return {
    ok: status === 0,
    rows,
    value: rows[0]?.[0] ?? null,
    error,
    stdout,
    stderr,
  };
}

// ─── actors (who runs the SQL) ────────────────────────────────────────────────

export type Actor =
  | { kind: "admin" } // role postgres (owner, BYPASSRLS, not superuser)
  | { kind: "superuser" } // supabase_admin
  | { kind: "service" } // service_role
  | { kind: "anon" }
  | { kind: "user"; id: string }; // authenticated, with a real auth.uid()

export const admin: Actor = { kind: "admin" };
export const superuser: Actor = { kind: "superuser" };
export const service: Actor = { kind: "service" };
export const anon: Actor = { kind: "anon" };
export const user = (id: string): Actor => ({ kind: "user", id });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function prelude(actor: Actor): string {
  switch (actor.kind) {
    case "admin":
    case "superuser":
      return "";
    case "service":
      return "SET ROLE service_role;\n";
    case "anon":
      return (
        "DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','',false); PERFORM set_config('request.jwt.claims','',false); END $$;\n" +
        "SET ROLE anon;\n"
      );
    case "user": {
      if (!UUID.test(actor.id)) throw new Error(`not a uuid: ${actor.id}`);
      return (
        `DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','${actor.id}',false); ` +
        `PERFORM set_config('request.jwt.claims', coalesce((SELECT json_build_object('sub',id,'email',email,'role','authenticated')::text FROM auth.users WHERE id='${actor.id}'),''), false); END $$;\n` +
        "SET ROLE authenticated;\n"
      );
    }
  }
}

const loginRole = (a: Actor) =>
  a.kind === "superuser" ? "supabase_admin" : "postgres";

function psqlArgs(db: string, actor: Actor): string[] {
  return [
    "exec",
    "-i",
    CONTAINER,
    "psql",
    "-h",
    "127.0.0.1",
    "-U",
    loginRole(actor),
    "-d",
    db,
    "-X",
    "-q",
    "-t",
    "-A",
    "-F",
    "\t",
    "-v",
    "ON_ERROR_STOP=1",
  ];
}

function script(actor: Actor, sql: string, app?: string): string {
  return (
    "\\set VERBOSITY verbose\n" +
    (app ? `SET application_name = '${app.replace(/'/g, "")}';\n` : "") +
    prelude(actor) +
    sql +
    "\n"
  );
}

/** Run SQL in its own session and wait for the result. */
export function sql(db: string, actor: Actor, text: string): Result {
  const r = spawnSync("docker", psqlArgs(db, actor), {
    input: script(actor, text),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return parse(r.stdout ?? "", r.stderr ?? "", r.status);
}

/** Run SQL in its own session without blocking: two of these are two real connections. */
export function sqlAsync(
  db: string,
  actor: Actor,
  text: string,
  app?: string,
): Promise<Result> {
  return new Promise((resolveP) => {
    const p = spawn("docker", psqlArgs(db, actor), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    p.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    p.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    p.on("close", (code) => resolveP(parse(out, err, code)));
    p.stdin.end(script(actor, text, app));
  });
}

/** SQL that must succeed; returns the first column of the first row. */
export function scalar(db: string, actor: Actor, text: string): string {
  const r = sql(db, actor, text);
  if (!r.ok) throw new Error(`SQL failed: ${r.error?.message}\n${text}`);
  return r.value ?? "";
}

/** Deterministic test ids. */
export const id = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** JSON as a SQL dollar-quoted jsonb literal (no escaping pitfalls). */
export const jsonb = (o: unknown): string =>
  `$jj$${JSON.stringify(o)}$jj$::jsonb`;

// ─── polling / concurrency ────────────────────────────────────────────────────

export async function waitFor(
  pred: () => boolean | Promise<boolean>,
  what: string,
  ms = 20_000,
  step = 100,
): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await pred()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, step));
  }
}

export interface Activity {
  app: string;
  state: string;
  waitType: string;
  waitEvent: string;
}

export function activity(db: string, appPrefix: string): Activity[] {
  const r = sql(
    db,
    superuser,
    `SELECT application_name, coalesce(state,''), coalesce(wait_event_type,''), coalesce(wait_event,'')
       FROM pg_stat_activity WHERE datname = '${db}' AND application_name LIKE '${appPrefix.replace(/'/g, "")}%'`,
  );
  return r.rows.map(([app, state, waitType, waitEvent]) => ({
    app,
    state,
    waitType,
    waitEvent,
  }));
}

/** The session is inside pg_sleep: it holds whatever locks its open transaction took. */
export const waitUntilSleeping = (db: string, app: string) =>
  waitFor(
    () =>
      activity(db, app).some((a) => a.app === app && a.waitEvent === "PgSleep"),
    `${app} to be inside pg_sleep`,
  );

/** The session is blocked on a lock held by another transaction (proof the calls really overlapped). */
export const waitUntilLockWaiting = (db: string, app: string) =>
  waitFor(
    () => activity(db, app).some((a) => a.app === app && a.waitType === "Lock"),
    `${app} to wait on a lock`,
  );

// ─── container lifecycle ──────────────────────────────────────────────────────

function docker(args: string[], input?: string) {
  return spawnSync("docker", args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function dockerAvailable(): string | null {
  const r = docker(["info", "--format", "{{.ServerVersion}}"]);
  return r.status === 0 ? (r.stdout ?? "").trim() : null;
}

export function removeContainer(): void {
  docker(["rm", "-f", "-v", CONTAINER]);
}

export function startContainer(): { port: string } {
  removeContainer();
  // Throwaway password, loopback-only published port. Nothing production-related.
  const password = `t${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const run = docker([
    "run",
    "-d",
    "--name",
    CONTAINER,
    "--label",
    CONTAINER_LABEL,
    "-p",
    "127.0.0.1::5432",
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    PG_IMAGE_REF,
  ]);
  if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr}`);
  const port =
    (docker(["port", CONTAINER, "5432/tcp"]).stdout ?? "")
      .trim()
      .split(/\r?\n/)[0] ?? "";
  if (!/^127\.0\.0\.1:\d+$/.test(port)) {
    removeContainer();
    throw new Error(`container port is not bound to 127.0.0.1 only: "${port}"`);
  }
  return { port };
}

/** True when the running container is exactly the pinned image. */
export function pinnedImageIsRunning(): boolean {
  const r = docker(["inspect", "--format", "{{.Image}}", CONTAINER]);
  const imageId = (r.stdout ?? "").trim();
  const digests = docker([
    "image",
    "inspect",
    "--format",
    '{{join .RepoDigests " "}}',
    imageId,
  ]);
  return (digests.stdout ?? "").includes(PG_IMAGE_DIGEST);
}

export async function waitForReady(): Promise<void> {
  const probe = () =>
    docker([
      "exec",
      CONTAINER,
      "psql",
      "-h",
      "127.0.0.1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-Atc",
      "select count(*) from pg_roles where rolname in ('anon','authenticated','service_role','authenticator')",
    ]).stdout?.trim() === "4";
  await waitFor(probe, "PostgreSQL to accept connections", 120_000, 1000);
  // The image restarts PostgreSQL once after its init scripts; require a stable second probe.
  await new Promise((r) => setTimeout(r, 5000));
  await waitFor(probe, "PostgreSQL to be stable", 60_000, 1000);
}

export interface ChainResult {
  applied: number;
}

/** Platform setup, then EVERY migration file in filename order, one psql run per file (like the Supabase CLI). */
export function applyChain(): ChainResult {
  if (!existsSync(PLATFORM_SQL))
    throw new Error("missing tests/docker/sql/platform_setup.sql");
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
  docker(["exec", CONTAINER, "rm", "-rf", "/tmp/mig"]);
  let r = docker(["cp", MIGRATIONS_DIR, `${CONTAINER}:/tmp/mig`]);
  if (r.status !== 0)
    throw new Error(`docker cp migrations failed: ${r.stderr}`);
  r = docker(["cp", PLATFORM_SQL, `${CONTAINER}:/tmp/platform_setup.sql`]);
  if (r.status !== 0)
    throw new Error(`docker cp platform setup failed: ${r.stderr}`);

  r = docker([
    "exec",
    CONTAINER,
    "psql",
    "-h",
    "127.0.0.1",
    "-U",
    "supabase_admin",
    "-d",
    CHAIN_DB,
    "-X",
    "-q",
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    "/tmp/platform_setup.sql",
  ]);
  if (r.status !== 0) throw new Error(`platform setup failed:\n${r.stderr}`);

  const loop = String.raw`cd /tmp/mig; n=0
for f in $(ls *.sql | LC_ALL=C sort); do
  n=$((n+1))
  out=$(psql -h 127.0.0.1 -U postgres -d ${CHAIN_DB} -X -q -v ON_ERROR_STOP=1 -f "$f" 2>&1 >/dev/null)
  rc=$?
  if [ $rc -ne 0 ]; then echo "FAIL $f (file #$n)"; echo "$out" | head -15; exit 1; fi
done
echo "OK $n"`.replace("${CHAIN_DB}", CHAIN_DB);
  r = docker(["exec", CONTAINER, "sh", "-c", loop]);
  const out = (r.stdout ?? "").trim();
  if (r.status !== 0 || !out.startsWith("OK")) {
    throw new Error(`migration chain failed -> ${out || r.stderr}`);
  }
  const applied = Number(out.split(" ")[1]);
  if (applied !== files.length)
    throw new Error(`applied ${applied} of ${files.length} migration files`);
  return { applied };
}

/** Freeze the chain as a template: each suite copies it instead of re-running 150+ files. */
export function createTemplate(): void {
  // Connect to template1, never to the database being copied. pg_cron's own
  // background worker also keeps a session on CHAIN_DB, so other sessions are
  // terminated first (the worker reconnects; the copy needs a short quiet window).
  let last = "";
  for (let i = 0; i < 10; i++) {
    const r = sql(
      "template1",
      superuser,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${CHAIN_DB}' AND pid <> pg_backend_pid();
       CREATE DATABASE ${TEMPLATE_DB} TEMPLATE ${CHAIN_DB} OWNER postgres`,
    );
    if (r.ok) return;
    last = r.error?.message ?? "";
    spawnSync(
      process.platform === "win32" ? "ping" : "sleep",
      process.platform === "win32" ? ["-n", "2", "127.0.0.1"] : ["1"],
    );
  }
  throw new Error(`create template failed: ${last}`);
}

/** A fresh database holding the full chain (copy of the template). */
export function createDatabase(name: string): string {
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(name))
    throw new Error(`bad database name: ${name}`);
  sql("template1", superuser, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  const r = sql(
    "template1",
    superuser,
    `CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB} OWNER postgres`,
  );
  if (!r.ok) throw new Error(`create database failed: ${r.error?.message}`);
  return name;
}

export function dropDatabase(name: string): void {
  sql("template1", superuser, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

export function shouldKeepContainer(): boolean {
  return KEEP_CONTAINER;
}

/** Previous server version (informational, used in assertions / reports). */
export const serverVersion = (db: string): string =>
  scalar(db, admin, "SHOW server_version");
