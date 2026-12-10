"use server";

import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { recordAuditBestEffort } from "@/lib/admin/audit";
import { updateInquiryStatusSchema } from "@/lib/admin/schemas";
import { revalidatePath } from "next/cache";

export async function updateInquiryStatus(
  id: string,
  status: "read" | "replied",
) {
  const ctx = await requirePermission("support.manage");
  const validated = updateInquiryStatusSchema.parse({ id, status });
  const { error } = await adminDb()
    .from("contact_inquiries")
    .update({ status: validated.status })
    .eq("id", validated.id);
  if (error) throw new Error("Failed to update inquiry");
  await recordAuditBestEffort(ctx, {
    action: "inquiry.status_changed",
    targetType: "inquiry",
    targetId: validated.id,
    after: { status: validated.status },
  });
  revalidatePath("/admin/inquiries");
}
