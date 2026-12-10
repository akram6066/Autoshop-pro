# Scheduled jobs

Three jobs run on a schedule. Each is a protected HTTP endpoint that calls a
plain function in `src/lib/jobs/`, so any scheduler that can send an HTTP
request can run them. Nothing in the job logic depends on Vercel.

| Job                                                                    | Endpoint                           | Schedule (UTC)                                | Logic                             |
| ---------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------- | --------------------------------- |
| Expire subscriptions, downgrade shops                                  | `/api/admin/run-downgrade`         | daily 01:00                                   | `lib/jobs/expireSubscriptions.ts` |
| Auto-bill ended paid trials (M-Pesa STK push)                          | `/api/admin/trigger-trial-billing` | daily 06:00                                   | `lib/jobs/trialBilling.ts`        |
| Prune old audit logs, synced queue rows, expired invites               | `/api/admin/run-prune`             | Sundays 03:00                                 | `lib/jobs/pruneOldData.ts`        |
| Settle M-Pesa payments a callback did not settle (queries Daraja only) | `/api/admin/reconcile-mpesa`       | suggested every 10 min; **not scheduled yet** | `lib/jobs/reconcileMpesa.ts`      |

All three accept `GET` and `POST` and run the same code for both.

The reconcile job is described in `docs/mpesa-verification.md`; it is not in
`vercel.json` yet (the schedule depends on your Vercel plan).

## Authentication

Send the existing `CRON_SECRET` as either header:

```
Authorization: Bearer <CRON_SECRET>
x-cron-secret: <CRON_SECRET>
```

A wrong or missing secret returns `401`; an unset `CRON_SECRET` on the app
returns `503`. No new secret is needed.

## Who calls them today

- **Vercel Cron** (`vercel.json`): `GET`, with `Authorization: Bearer` added
  automatically from the project's `CRON_SECRET`. Production deployments only
  ([Vercel docs](https://vercel.com/docs/schedules/handle-runs)).
  **Deployability is not guaranteed by the tests.** The unit tests import the working
  tree; Vercel deploys what is committed. At the time of writing the committed routes
  export only `POST` (a GET gets 405) and the helpers they would need are untracked.
  Check with `node scripts/check-cron-deployability.mjs` (against git HEAD) and
  `... --worktree` (lists the files to commit together). Whether `CRON_SECRET` is set
  and the jobs have ever run in production is **unverified**: look at the Vercel
  dashboard (Cron Jobs tab, logs).
- **pg_cron + pg_net** (migration `20260606120000`): `POST` with
  `x-cron-secret`, for trial billing, if both extensions are enabled.
- `expire_stale_subscriptions()` and `prune_old_data()`: migrations 058 and 063
  _try_ to schedule them inside Postgres with pg_cron, but only `IF` the extension
  exists and with `EXCEPTION WHEN OTHERS THEN NULL`, so a missing extension or a failed
  `cron.schedule` is silent. **Do not assume pg_cron runs them**; check `cron.job` and
  `cron.job_run_details` (docs/production-verification-phase4.md section 12.2).
- Nothing user-visible depends on `prune_old_data` running: invitations past
  `expires_at` are hidden by an RLS policy (migration 20261126133000), not by this job.

## Running them from a Linux host (future VPS)

Keep the secret in a root-only file used by the scheduler, not in the app's
environment. `APP_URL` below is only a variable for this timer.

`/etc/autoshop/cron.env` (mode `0600`, owner root):

```
APP_URL=https://your-domain.example
CRON_SECRET=...same value the app uses...
```

### Plain cron

```cron
0 1 * * *  . /etc/autoshop/cron.env && curl -fsS --max-time 120 -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/admin/run-downgrade"
0 6 * * *  . /etc/autoshop/cron.env && curl -fsS --max-time 120 -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/admin/trigger-trial-billing"
0 3 * * 0  . /etc/autoshop/cron.env && curl -fsS --max-time 120 -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/admin/run-prune"
```

### systemd timer (one pair per job; example: trial billing)

`/etc/systemd/system/autoshop-trial-billing.service`

```ini
[Unit]
Description=AutoShop Pro trial billing
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/autoshop/cron.env
ExecStart=/usr/bin/curl -fsS --max-time 120 -X POST \
  -H "Authorization: Bearer ${CRON_SECRET}" \
  ${APP_URL}/api/admin/trigger-trial-billing
```

`/etc/systemd/system/autoshop-trial-billing.timer`

```ini
[Unit]
Description=Run AutoShop Pro trial billing daily

[Timer]
OnCalendar=*-*-* 06:00:00 UTC
Persistent=true
RandomizedDelaySec=0

[Install]
WantedBy=timers.target
```

Enable with `systemctl enable --now autoshop-trial-billing.timer`. Use the same
pattern for `run-downgrade` (`*-*-* 01:00:00 UTC`) and `run-prune`
(`Sun *-*-* 03:00:00 UTC`). `Persistent=true` runs a missed job after downtime.
`curl -f` makes the unit fail on a non-2xx response so `systemctl`/journal show
it.

## Run ONE scheduler per job

Running the same job from two places (for example Vercel Cron and pg_net, or
Vercel Cron and a new VPS timer) is not needed. When you move to a VPS, remove
the `crons` entries from `vercel.json` and disable the pg_net job at the same
time so the job is owned by one scheduler.

## What happens if a job runs twice

| Job                  | Repeat or overlapping runs                                                                                                                                                                                                                                                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prune                | Safe. Only deletes rows past their age limit; a second run deletes nothing more.                                                                                                                                                                                                                                                                                     |
| Expire subscriptions | Safe in practice: a second run finds nothing left to expire. The database function updates by user id without re-checking the status, so an overlapping run could, in a narrow window, expire a subscription that a payment confirmation renewed at that moment. Do not overlap it with itself.                                                                      |
| Trial billing        | Safe. Each subscription is claimed with one conditional `UPDATE` (`trial_billing_initiated_at IS NULL`) before any M-Pesa request, so only one caller sends the push. A claimed subscription is never re-billed automatically, even if the push failed: a timeout cannot show whether the prompt was sent. Failed pushes are written to the admin log for follow-up. |

Vercel documents that cron delivery is best-effort and may deliver a run twice
or skip one, so these guarantees matter even without a second scheduler.
