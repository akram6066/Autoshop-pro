import { NextRequest, NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";

/**
 * RETIRED: shop owners can no longer set another user's global password.
 *
 * A staff member may also own or work in other shops, so a shop-level owner
 * must never control their account. Password administration is left to the
 * user ("Forgot password") and to platform admins via the Supabase dashboard.
 *
 * This handler never calls Supabase Auth admin APIs and performs no writes.
 */
export const POST = withAuth(async (_request: NextRequest) => {
  return NextResponse.json(
    {
      error:
        "Shop owners can no longer reset staff passwords. Ask the staff member to use “Forgot password” on the sign-in page.",
    },
    { status: 410 },
  );
});
