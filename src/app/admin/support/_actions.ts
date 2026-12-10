"use server";

import { revalidatePath } from "next/cache";
import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { recordAuditBestEffort } from "@/lib/admin/audit";
import { addTicketNoteSchema, updateTicketSchema } from "@/lib/admin/schemas";

export type TicketResult = { ok: true } | { ok: false; error: string };

/** Change a ticket's status, priority or assignee. Only the fields passed are changed. */
export async function updateTicket(input: {
  id: string;
  ticketStatus?: string;
  priority?: string;
  assignedTo?: string | null;
}): Promise<TicketResult> {
  const ctx = await requirePermission("support.manage");
  const parsed = updateTicketSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const { id, ticketStatus, priority, assignedTo } = parsed.data;

  const db = adminDb();
  if (assignedTo) {
    // Tickets can only be handed to a Super or Support admin, who hold support.manage.
    const { data: target } = await db
      .from("platform_admins")
      .select("role")
      .eq("user_id", assignedTo)
      .maybeSingle<{ role: string }>();
    if (!target || !["super_admin", "support_admin"].includes(target.role)) {
      return {
        ok: false,
        error: "That person can't be assigned support tickets.",
      };
    }
  }

  const patch: Record<string, unknown> = {};
  if (ticketStatus !== undefined) patch.ticket_status = ticketStatus;
  if (priority !== undefined) patch.priority = priority;
  if (assignedTo !== undefined) patch.assigned_to = assignedTo;
  if (Object.keys(patch).length === 0) return { ok: true };

  const { data: before } = await db
    .from("contact_inquiries")
    .select("ticket_status, priority, assigned_to")
    .eq("id", id)
    .maybeSingle();
  if (!before) return { ok: false, error: "That ticket no longer exists." };

  const { error } = await db
    .from("contact_inquiries")
    .update(patch)
    .eq("id", id);
  if (error) return { ok: false, error: "Failed to update the ticket." };

  await recordAuditBestEffort(ctx, {
    action: "ticket.updated",
    targetType: "ticket",
    targetId: id,
    before,
    after: patch,
  });
  revalidatePath("/admin/support");
  revalidatePath(`/admin/support/${id}`);
  return { ok: true };
}

/**
 * Add an internal note (staff only) or log a communication with the customer. Neither is
 * sent to the customer: the app has no outbound e-mail yet, so a "communication" entry is a
 * record of something done outside the app.
 */
export async function addTicketNote(input: {
  ticketId: string;
  kind: "internal" | "communication";
  body: string;
}): Promise<TicketResult> {
  const ctx = await requirePermission("support.manage");
  const parsed = addTicketNoteSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid request.",
    };

  const { error } = await adminDb().from("ticket_notes").insert({
    ticket_id: parsed.data.ticketId,
    author_id: ctx.adminId,
    kind: parsed.data.kind,
    body: parsed.data.body,
  });
  if (error) return { ok: false, error: "Failed to save the note." };

  // The note text itself is not copied into the audit trail.
  await recordAuditBestEffort(ctx, {
    action:
      parsed.data.kind === "internal"
        ? "ticket.note_added"
        : "ticket.communication_logged",
    targetType: "ticket",
    targetId: parsed.data.ticketId,
  });
  revalidatePath(`/admin/support/${parsed.data.ticketId}`);
  revalidatePath("/admin/support");
  return { ok: true };
}
