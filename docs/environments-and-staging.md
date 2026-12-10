# Environments, staging and Vercel isolation

Names only; no values. The template is `.env.example` (committed, placeholders only).

## Why this exists

Local tooling must never be able to reach production by accident. The Supabase CLI link state
(`supabase/.temp/`) is now untracked and git-ignored, so a clone or CI job has no link and the CLI
refuses to act until a project is explicitly linked. Never run `supabase link` with a production
reference from a development machine; pass the staging reference deliberately.

## Variable inventory

| Variable                                                | Kind                   | Used by                                             | Dev         | Staging              | Never reuse production value |
| ------------------------------------------------------- | ---------------------- | --------------------------------------------------- | ----------- | -------------------- | ---------------------------- |
| NEXT_PUBLIC_SUPABASE_URL                                | public                 | browser + server clients                            | local stack | staging project      | yes                          |
| NEXT_PUBLIC_SUPABASE_ANON_KEY                           | public                 | clients                                             | local       | staging              | yes                          |
| SUPABASE_SERVICE_ROLE_KEY                               | **server secret**      | `src/lib/admin/db.ts`, cron, admin                  | local       | staging              | yes                          |
| NEXT_PUBLIC_ROOT_DOMAIN                                 | public, build-time     | host routing (`src/lib/hosts.ts`, `next.config.ts`) | unset       | domain or unset      | n/a                          |
| CRON_SECRET                                             | server secret          | `/api/admin/*` cron routes                          | own value   | own value            | yes                          |
| MPESA_ENVIRONMENT                                       | server                 | Daraja client                                       | sandbox     | sandbox              | yes                          |
| MPESA_CONSUMER_KEY / \_SECRET / \_SHORTCODE / \_PASSKEY | server secret          | STK push                                            | sandbox app | sandbox app          | yes                          |
| MPESA_CALLBACK_BASE_URL                                 | server                 | callback URL builder                                | tunnel URL  | staging URL          | yes                          |
| MPESA_CALLBACK_SECRET                                   | server secret          | `/api/mpesa/callback/<secret>`                      | own         | own                  | yes                          |
| UPSTASH_REDIS_REST_URL / \_TOKEN                        | server secret          | rate limiting (`src/lib/api/rate-limit.ts`)         | optional    | separate database    | yes                          |
| NEXT_PUBLIC_SENTRY_DSN                                  | public                 | error reporting                                     | optional    | separate project/env | prefer                       |
| SENTRY_AUTH_TOKEN                                       | build secret           | source-map upload (CI + build)                      | not needed  | build only           | yes                          |
| STAFF_REMOVAL_ENABLED                                   | server flag            | staff removal endpoint                              | false       | per migration state  | n/a                          |
| SYNC_LEGACY_OWNER_UNTIL                                 | server flag, temporary | `/api/sync`                                         | unset       | unset                | n/a                          |
| SUPABASE_URL / SUPABASE_ANON_KEY                        | script-only            | seed scripts (default local)                        | optional    | no                   | yes                          |
| BASE_URL, E2E_EMAIL, E2E_PASSWORD, E2E_SHOP_ID          | test-only              | Playwright                                          | optional    | test user only       | yes                          |
| AUTOSHOP_PG_CONTAINER, AUTOSHOP_PG_KEEP                 | test-only              | Docker DB harness                                   | optional    | no                   | n/a                          |

The service-role key bypasses row-level security. It must exist only in server environments
(Vercel "Sensitive" variable). Never prefix it `NEXT_PUBLIC_`, never import it from client code.
Auth and payment redirects are built from `window.location.origin`, and the Daraja callback from
`MPESA_CALLBACK_BASE_URL`.

## Separate Vercel staging project (instructions; do not link until the staging project exists)

1. In the Vercel dashboard create a NEW project from the same repository (e.g. `autoshop-pro-staging`);
   set its Production Branch to the `staging` branch. Do not reuse the project referenced by the
   local `.vercel/project.json` (that is the production project; the folder is git-ignored).
2. Environment variables: enter every variable above in the staging project only, with staging
   values (new Supabase project, new Upstash database, Daraja sandbox, fresh secrets). Mark secrets
   Sensitive. Use Preview and Production scopes of the _staging_ project; leave Development empty.
3. Build-time domain: `NEXT_PUBLIC_ROOT_DOMAIN` is inlined at build. On `*.vercel.app` leave it
   unset (no host rules). For a custom staging domain set it before the build and redeploy after any change.
4. Redirects: in the staging Supabase project set Site URL to the staging origin and add
   `<origin>/api/auth/callback` to the redirect allow-list. In Daraja set the sandbox callback to
   `<staging origin>/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`.
5. Crons: `vercel.json` registers four cron paths. They run only on the Production deployment of
   the project, using that project's `CRON_SECRET`.
6. Guard against production credentials: before the first deployment confirm the
   `NEXT_PUBLIC_SUPABASE_URL` host differs from the production project host, and that no staging
   variable value equals a production one. Link the Vercel CLI only after the project exists, from a
   clean working directory, and check `vercel project ls` before any deploy.
7. GitHub Actions (`ci.yml`) reads repository secrets; use a separate staging environment's secrets
   if CI ever builds against a hosted project.
