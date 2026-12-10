import { NextRequest, NextResponse } from "next/server";
import { authorizeCron } from "@/lib/api/cron-auth";
import { runTrialBilling } from "@/lib/jobs/trialBilling";

// Scheduled entry point (daily). Business logic: lib/jobs/trialBilling.ts,
// which claims each subscription before any M-Pesa request so overlapping or
// repeated invocations cannot send a second prompt.
// Secured by CRON_SECRET - same as run-downgrade.
async function handle(req: NextRequest) {
  const denied = authorizeCron(req, "trigger-trial-billing");
  if (denied) return denied;

  const result = await runTrialBilling();
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  return NextResponse.json({ ok: true, ...result.data });
}

export const GET = handle;
export const POST = handle;
