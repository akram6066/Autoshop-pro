import { NextRequest, NextResponse } from "next/server";
import { authorizeCron } from "@/lib/api/cron-auth";
import { runExpireSubscriptions } from "@/lib/jobs/expireSubscriptions";

// Scheduled entry point. Business logic: lib/jobs/expireSubscriptions.ts.
// Callers: Vercel Cron (GET, vercel.json), pg_cron/pg_net or a host cron (POST).
// Secured by CRON_SECRET (Authorization: Bearer, or x-cron-secret).
async function handle(req: NextRequest) {
  const denied = authorizeCron(req, "run-downgrade");
  if (denied) return denied;

  const result = await runExpireSubscriptions();
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  return NextResponse.json({ ok: true, expired: result.data.expired });
}

export const GET = handle;
export const POST = handle;
