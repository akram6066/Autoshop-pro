import { NextResponse } from "next/server";

// The id of the running deployment. Same value next.config.ts hands to Next as `deploymentId`,
// which Next writes on the page as <html data-dpl-id>. An open app compares the two (see
// useAutoUpdate) to learn that a newer version has been deployed.
export const dynamic = "force-dynamic";

export function GET() {
  const id =
    process.env.NEXT_DEPLOYMENT_ID ??
    process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ??
    "";
  return NextResponse.json(
    { id },
    { headers: { "Cache-Control": "no-store, max-age=0" } },
  );
}
