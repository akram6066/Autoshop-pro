/**
 * POST /api/sync — replays the client's offline queue, in order.
 *
 * This file handles the HTTP side (auth, rate limit, size and schema checks,
 * shop membership). Running one command lives in _lib/runSyncCommand.ts and
 * the per-command Supabase calls in _lib/commandHandlers.ts.
 */
import { NextRequest, NextResponse } from "next/server";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { logRequest } from "@/lib/api/logger";
import { syncPayloadSchema } from "@/lib/validations/api";
import { withAuth } from "@/lib/api/with-auth";
import { runSyncCommand, type SyncCommandResult } from "./_lib/runSyncCommand";
import { legacyOwnerStatus, logLegacyOwnerTraffic } from "./_lib/legacyOwner";
import { runRecoveryCommand } from "./_lib/recovery";

export const POST = withAuth(
  async (request: NextRequest, { user, supabase }) => {
    logRequest(request, user.id);

    const limited = await enforceRateLimit(
      request,
      { name: "sync", limit: 30, windowSec: 60 },
      user.id,
    );
    if (limited) return limited;

    // Guard against excessively large sync payloads before parsing JSON
    const contentLength = request.headers.get("content-length");
    if (contentLength && parseInt(contentLength, 10) > 2 * 1024 * 1024) {
      return NextResponse.json(
        { error: "Payload too large (max 2MB)" },
        { status: 413 },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const result = syncPayloadSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        { error: "Validation failed", details: result.error.format() },
        { status: 400 },
      );
    }

    const { shop_id, commands } = result.data;

    const { data: membership, error: membershipError } = await supabase
      .from("shop_members")
      .select("role")
      .eq("shop_id", shop_id)
      .eq("user_id", user.id)
      .single();

    if (!membership) {
      // .single() reports "no row" as PGRST116. Any OTHER error means the
      // lookup itself failed: temporary, so the client keeps the entries
      // pending instead of failing them.
      if (membershipError && membershipError.code !== "PGRST116") {
        return NextResponse.json(
          { error: "Could not verify shop membership. Will retry." },
          { status: 503 },
        );
      }
      // Confirmed: the caller is not (or no longer) a member of this shop.
      // A permanent condition, tagged so the client marks the entries failed
      // instead of retrying forever (a bare 403 stays temporary).
      return NextResponse.json(
        {
          error: "You are no longer a member of this shop.",
          code: "not_a_member",
        },
        { status: 403 },
      );
    }

    // Run commands strictly in order — a RECORD_SALE that sells a product
    // created offline in the same batch must not race with MANAGE_PRODUCT.
    // If one command fails, we continue (the client handles individual failures)
    // so a bad sale doesn't block a product update queued after it.
    // TEMPORARY legacy-client window (./_lib/legacyOwner.ts): off unless
    // SYNC_LEGACY_OWNER_UNTIL names a near-future date. One aggregate log
    // line per request tells you when old clients are gone.
    const legacy = legacyOwnerStatus();
    logLegacyOwnerTraffic({
      status: legacy,
      missingOwner: commands.filter((c) => !c.owner_user_id).length,
      total: commands.length,
      shopId: shop_id,
      userId: user.id,
    });

    const results: SyncCommandResult[] = [];
    for (const cmd of commands) {
      if (cmd.recovery) {
        // Owner-reviewed recovery of a quarantined operation: its own checks
        // (owner role from the membership row above, allow-list, audit first).
        results.push(
          await runRecoveryCommand(cmd, {
            user,
            supabase,
            shopId: shop_id,
            role: membership.role,
          }),
        );
        continue;
      }
      results.push(
        await runSyncCommand(cmd, {
          user,
          supabase,
          shopId: shop_id,
          acceptLegacyOwner: legacy.active,
        }),
      );
    }

    if (commands.some((c) => c.command === "RECORD_SALE")) {
      void supabase.rpc("refresh_sales_summary").then(
        () => {},
        () => {},
      );
    }

    return NextResponse.json({
      ok: true,
      server_time: new Date().toISOString(),
      results,
    });
  },
);
