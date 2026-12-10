# PostgreSQL 17 Docker integration tests

Repeatable tests that run the **real** migration chain on **real PostgreSQL 17** (the
Supabase image, with the real Supabase roles and default privileges), using separate
database connections for concurrency. They complement, and do not replace, the PGlite
suites.

| Suite           | Command               | Engine                             | Connections             | Supabase roles / ACLs                                  |
| --------------- | --------------------- | ---------------------------------- | ----------------------- | ------------------------------------------------------ |
| Unit            | `npm test`            | none                               | n/a                     | n/a                                                    |
| PGlite          | `npm run test:db`     | PostgreSQL **16**, in-process WASM | **one**                 | hand-written stubs (`tests/db/sql/supabase_stubs.sql`) |
| **Docker PG17** | `npm run test:docker` | PostgreSQL **17.6**, real server   | **many** (one per call) | the real image                                         |

PGlite cannot run a true concurrency test, cannot see PostgreSQL 17 features (for example
the `MAINTAIN` table privilege) and only models Supabase's defaults. Use the Docker suite
for anything about locks, races, privileges, ownership or version-specific behaviour.

## Safety

- The container is created for the run and removed afterwards. It is **disposable**.
- Its password is random and thrown away. Its port is published on **127.0.0.1 only**
  (`-p 127.0.0.1::5432`); the harness refuses to continue if the bound address is anything else.
- Nothing reads production credentials, `.env*` files, connection strings or data. The
  harness never opens a network connection to a database: it runs `psql` **inside** the container
  through `docker exec`.
- Migrations are applied from `supabase/migrations/` as they are. They are never edited.

## Requirements

- Docker engine reachable by the current user (`docker info` works).
- Node 22 and `npm ci`. No extra npm dependency is needed.
- About 4.6 GB of disk for the image, and a first run that downloads it.

## Run

```bash
docker pull supabase/postgres@sha256:0d16f6b3441ecf21318b0b45fce78ffb6a469dd141119ebfd4810088f417a857   # optional, once
npm run test:docker
```

What happens: the harness starts the pinned image, applies `tests/docker/sql/platform_setup.sql`
(see below) and then **every** migration file in filename order, one `psql` run per file
(like the Supabase CLI). If a migration fails the run stops and names the migration. The result
is frozen as a template database; each test file copies it into its own database, so suites
cannot affect each other. About a minute for the whole run.

## Clean up

The harness removes its container when the run ends, also after a failure. If a run is killed:

```bash
npm run test:docker:clean        # docker rm -f -v autoshop-pg17-test
```

To keep the container for debugging, run with `AUTOSHOP_PG_KEEP=1`, then
`docker exec -it autoshop-pg17-test psql -h 127.0.0.1 -U postgres -d platform_t` (databases
are named after the suite), and clean up afterwards with the command above.

## The image and how to upgrade it

`tests/docker/config.ts` pins `supabase/postgres@sha256:0d16f6b3…` (the index digest of tag
`17.6.1.066`). A moving tag is never used. To upgrade: pull the new tag, copy its digest from
`docker images --digests`, update `PG_IMAGE_DIGEST` and the digest in
`.github/workflows/db-docker.yml`, and run the suite.

The image is the **database only**. It is not a full Supabase stack: there is no GoTrue, PostgREST,
Realtime or Storage. Tests call RPCs and tables as the real roles (`anon`, `authenticated`
with a real `auth.uid()`, `service_role`), which is what PostgREST does, but the HTTP layer
is not exercised.

## Platform setup (what the repository chain needs and the image lacks)

`tests/docker/sql/platform_setup.sql`:

- `auth.jwt()`, recreated with the standard definition. A real project gets it from GoTrue's own
  migrations; the bare image has only `uid()`, `role()` and `email()`. Without it the chain fails at
  `20260709081800_fix_shop_invites_policy.sql`.
- `CREATE EXTENSION pg_cron`, so migrations that branch on pg_cron take the production branch.
- **Not** installed: `pg_net`. The trial-billing cron branch that needs it is not exercised here.

## Writing a test

```ts
import {
  admin,
  user,
  createDatabase,
  scalar,
  sql,
  sqlAsync,
  id,
  jsonb,
} from "./pgDocker";

const db = createDatabase("my_suite_t"); // a full-chain database
sql(
  db,
  admin,
  `INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${id(1)}','a@t.test','{}')`,
);
const r = sql(db, user(id(1)), "SELECT public.some_rpc(...)"); // role authenticated, auth.uid() = id(1)
expect(r.error).toMatchObject({
  code: "23505",
  detail: "idempotency_mismatch",
});
```

Actors: `admin` (role `postgres`: owner, BYPASSRLS, not superuser), `superuser`
(`supabase_admin`), `service`, `anon`, `user(id)`.

Concurrency: start session A with `sqlAsync(db, actor, "BEGIN; <call>; SELECT pg_sleep(4); COMMIT;", "app_a")`,
`await waitUntilSleeping(db, "app_a")`, start session B with its own `sqlAsync(..., "app_b")`,
`await waitUntilLockWaiting(db, "app_b")` (proof the calls overlap), then await both and assert the
final state. Never rely on timing alone.

## Limits

- One database server, one Docker host. It proves behaviour on PostgreSQL 17.6; it does not prove
  anything about the production project's own version, extensions or ACLs (inspect those read-only).
- Test files run one at a time (they share one container).
