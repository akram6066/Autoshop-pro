import "server-only";
import { headers } from "next/headers";
import { adminDb } from "@/lib/admin/db";
import type { AdminContext } from "@/lib/admin/require-admin";

export type AuditSeverity = "info" | "warning" | "critical";

export interface AuditEntry {
  action: string;
  targetType?: string;
  targetId?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
  severity?: AuditSeverity;
}

const SECRET_KEY =
  /pass(word)?|secret|token|api[_-]?key|authorization|service[_-]?role/i;

/** Drops anything that looks like a secret so the audit trail can never leak one. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth > 5) return "[truncated]";
  if (Array.isArray(value))
    return value.slice(0, 50).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
  }
  return out;
}

async function requestMeta(): Promise<{
  ip: string | null;
  ua: string | null;
}> {
  try {
    const h = await headers();
    const fwd = h.get("x-forwarded-for");
    return {
      ip: (fwd ? fwd.split(",")[0].trim() : h.get("x-real-ip")) || null,
      ua: h.get("user-agent")?.slice(0, 300) ?? null,
    };
  } catch {
    return { ip: null, ua: null };
  }
}

/**
 * Appends one row to the immutable audit trail. THROWS if it cannot be written: destructive
 * and privilege-changing actions call this BEFORE acting and stop when it fails, so an
 * action is never taken without a record of it.
 */
export async function recordAudit(
  ctx: Pick<AdminContext, "adminId" | "role">,
  entry: AuditEntry,
): Promise<void> {
  const { ip, ua } = await requestMeta();
  const { error } = await adminDb()
    .from("admin_audit_log")
    .insert({
      admin_id: ctx.adminId,
      admin_role: ctx.role,
      action: entry.action,
      target_type: entry.targetType ?? null,
      target_id: entry.targetId ?? null,
      before_value: entry.before === undefined ? null : redact(entry.before),
      after_value: entry.after === undefined ? null : redact(entry.after),
      reason: entry.reason?.slice(0, 1000) ?? null,
      severity: entry.severity ?? "info",
      ip_address: ip,
      user_agent: ua,
    });
  if (error) throw new Error(`audit write failed: ${error.message}`);
}

/** For routine, reversible actions: a failed audit write is logged but does not block. */
export async function recordAuditBestEffort(
  ctx: Pick<AdminContext, "adminId" | "role">,
  entry: AuditEntry,
): Promise<void> {
  try {
    await recordAudit(ctx, entry);
  } catch (err) {
    console.error("[admin/audit] write failed:", err);
  }
}

export type AuditGate =
  | { ok: true; failed: () => Promise<void> }
  | { ok: false; error: string };

export const AUDIT_UNAVAILABLE_MESSAGE =
  "Could not record this in the audit trail, so nothing was changed.";

/**
 * Audit-FIRST gate for changes that move money, limits or access. The record is written
 * before the change; if it cannot be written the change must not happen. `failed()` appends
 * an `<action>.failed` follow-up when the change itself then fails, so the trail never claims
 * something happened that did not.
 */
export async function auditFirst(
  ctx: Pick<AdminContext, "adminId" | "role">,
  entry: AuditEntry,
): Promise<AuditGate> {
  try {
    await recordAudit(ctx, entry);
  } catch (err) {
    console.error("[admin/audit] audit-first write failed:", err);
    return { ok: false, error: AUDIT_UNAVAILABLE_MESSAGE };
  }
  return {
    ok: true,
    failed: () =>
      recordAuditBestEffort(ctx, {
        action: `${entry.action}.failed`,
        targetType: entry.targetType,
        targetId: entry.targetId,
        reason: "The change was attempted but did not complete.",
        severity: "warning",
      }),
  };
}

/**
 * Security events that must never break or block the request they describe (sign-in, denied
 * access). A duplicate (same admin, action and target) is expected and silently ignored: the
 * unique index uq_admin_audit_once turns repeats into a no-op, which is also the flood guard.
 */
export async function recordSecurityEvent(entry: {
  userId: string;
  role: string | null;
  action: "admin.login" | "admin.access_denied";
  targetType: string;
  targetId: string;
  severity?: AuditSeverity;
  reason?: string;
}): Promise<void> {
  try {
    const { ip, ua } = await requestMeta();
    const { error } = await adminDb()
      .from("admin_audit_log")
      .insert({
        admin_id: entry.userId,
        admin_role: entry.role,
        action: entry.action,
        target_type: entry.targetType,
        target_id: entry.targetId,
        reason: entry.reason?.slice(0, 1000) ?? null,
        severity: entry.severity ?? "info",
        ip_address: ip,
        user_agent: ua,
      });
    if (error && error.code !== "23505") {
      console.error(
        "[admin/audit] security event write failed:",
        error.message,
      );
    }
  } catch (err) {
    console.error("[admin/audit] security event write failed:", err);
  }
}
