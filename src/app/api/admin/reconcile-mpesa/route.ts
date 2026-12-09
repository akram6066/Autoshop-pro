import { NextRequest, NextResponse } from "next/server";
import { authorizeCron } from "@/lib/api/cron-auth";
import { runReconcileMpesa } from "@/lib/jobs/reconcileMpesa";

// Scheduled entry point. Business logic: lib/jobs/reconcileMpesa.ts.
// Settles M-Pesa payments that a callback did not settle, by asking Daraja
// (STK Push Query). Only queries: it never sends anything to a customer.
// Secured by CRON_SECRET - same as the other scheduled jobs.
async function handle(req: NextRequest) {
  const denied = authorizeCron(req, "reconcile-mpesa");
  if (denied) return denied;

  const result = await runReconcileMpesa();
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  return NextResponse.json({ ok: true, ...result.data });
}

export const GET = handle;
export const POST = handle;
