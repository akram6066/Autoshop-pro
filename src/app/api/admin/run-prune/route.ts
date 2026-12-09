import { NextRequest, NextResponse } from "next/server";
import { authorizeCron } from "@/lib/api/cron-auth";
import { runPruneOldData } from "@/lib/jobs/pruneOldData";

// Scheduled entry point (weekly). Business logic: lib/jobs/pruneOldData.ts.
// Also registered in pg_cron by migration 063.
// Secured by CRON_SECRET - same as run-downgrade.
async function handle(req: NextRequest) {
  const denied = authorizeCron(req, "run-prune");
  if (denied) return denied;

  const result = await runPruneOldData();
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  return NextResponse.json({ ok: true, ...result.data });
}

export const GET = handle;
export const POST = handle;
