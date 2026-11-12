import { NextRequest, NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";

/**
 * RETIRED: shop owners can no longer delete another user's global account.
 *
 * Deleting the Supabase Auth user removed the person from EVERY shop and
 * cascaded their subscription and payment history. Owners now use
 * POST /api/shop/members/remove, which removes only their own shop's
 * membership. Global account deletion is a platform-admin action
 * (admin/users deleteUser, behind requireAdmin).
 *
 * This handler never calls Supabase Auth admin APIs and performs no writes.
 */
export const POST = withAuth(async (_request: NextRequest) => {
  return NextResponse.json(
    {
      error:
        "Deleting staff accounts is no longer available. Use “Remove from this shop” instead.",
    },
    { status: 410 },
  );
});
