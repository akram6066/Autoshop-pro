import { NextRequest, NextResponse } from "next/server";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { logRequest } from "@/lib/api/logger";
import { removeShopMemberSchema } from "@/lib/validations/api";
import { withAuth } from "@/lib/api/with-auth";

/**
 * POST /api/shop/members/remove
 *
 * A shop owner removes one staff member from THEIR OWN shop. This only deletes
 * that shop's membership row; the member's account, other shops, subscriptions
 * and history are untouched.
 *
 * Every rule and every write lives in the remove_staff_member() database
 * function (20261112150000_scope_staff_removal.sql), which runs as one
 * transaction under the caller's own session. This route never uses the
 * service-role client and never calls Supabase Auth admin APIs.
 * The authoritative audit record (MEMBER_REMOVED, with the real actor) is
 * written by the on_member_modified trigger in that same transaction.
 *
 * Rollout gate: the endpoint stays unavailable (503, no RPC) until the server
 * env var STAFF_REMOVAL_ENABLED is exactly "true". Set it only after
 * 20261112150000_scope_staff_removal.sql is applied and verified; before that,
 * remove_staff_member() is the old definition that can remove co-owners.
 */

// Messages raised by remove_staff_member() that are safe to show the user.
const KNOWN_MESSAGES = new Set([
  "Only shop owners can remove members",
  "You cannot remove yourself from the shop",
  "This user is not a member of this shop",
  "Shop owners cannot be removed",
  "Platform administrators cannot be removed by shop owners",
  "A shop and a member are required",
]);

const STATUS_BY_CODE: Record<string, number> = {
  "42501": 403,
  P0002: 404,
  "22023": 400,
};

const GENERIC: Record<number, string> = {
  400: "This member cannot be removed.",
  403: "You are not allowed to remove this member.",
  404: "This user is not a member of this shop.",
  500: "Could not remove this member. Please try again.",
};

export const POST = withAuth(
  async (request: NextRequest, { user, supabase }) => {
    logRequest(request, user.id);

    if (process.env.STAFF_REMOVAL_ENABLED !== "true") {
      return NextResponse.json(
        {
          error:
            "Removing staff is temporarily unavailable. Please try again later.",
        },
        { status: 503 },
      );
    }

    const limited = await enforceRateLimit(
      request,
      { name: "remove-shop-member", limit: 10, windowSec: 3600 },
      user.id,
    );
    if (limited) return limited;

    const body = await request.json().catch(() => null);
    const parsed = removeShopMemberSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0].message },
        { status: 400 },
      );
    }

    const { error } = await supabase.rpc("remove_staff_member", {
      p_shop_id: parsed.data.shop_id,
      p_user_id: parsed.data.user_id,
    });

    if (error) {
      const status = STATUS_BY_CODE[error.code ?? ""] ?? 500;
      if (status === 500) {
        console.error(
          "[shop/members/remove] remove_staff_member failed:",
          error,
        );
      }
      const message = KNOWN_MESSAGES.has(error.message)
        ? error.message
        : GENERIC[status];
      return NextResponse.json({ error: message }, { status });
    }

    return NextResponse.json({ ok: true });
  },
);
