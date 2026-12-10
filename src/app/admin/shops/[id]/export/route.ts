import { NextResponse } from "next/server";
import { z } from "zod";
import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { auditFirst } from "@/lib/admin/audit";

export const dynamic = "force-dynamic";

/**
 * Business information export (JSON download). Contains the business profile, owner/members'
 * names and emails, subscription and counts. It deliberately contains NO customer records, sales
 * lines or secrets. Needs businesses.view; the export itself is audited first, and refused when
 * it cannot be recorded.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  let ctx;
  try {
    ctx = await requirePermission("businesses.view");
  } catch {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Invalid business id" }, { status: 400 });
  }

  const { data, error } = await adminDb().rpc("admin_business_overview", {
    p_admin_id: ctx.adminId,
    p_shop_id: id,
  });
  if (error?.code === "P0002")
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (error || !data)
    return NextResponse.json(
      { error: "Could not load the business" },
      { status: 500 },
    );

  const gate = await auditFirst(ctx, {
    action: "business.exported",
    targetType: "business",
    targetId: id,
    severity: "info",
  });
  if (!gate.ok)
    return NextResponse.json({ error: gate.error }, { status: 503 });

  const o = data as Record<string, unknown>;
  const body = {
    exportedAt: new Date().toISOString(),
    business: o.shop,
    owner: o.owner,
    contact: o.contact,
    subscription: o.subscription,
    counts: o.counts,
    inventory: o.inventory,
    categories: o.categories,
    lastActivityAt: o.lastActivityAt,
    members: o.members,
  };
  const safeName = String((o.shop as { name?: string })?.name ?? "business")
    .replace(/[^a-z0-9]+/gi, "-")
    .slice(0, 40);
  return new NextResponse(JSON.stringify(body, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="business-${safeName}-${id.slice(0, 8)}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
