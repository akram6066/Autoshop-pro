// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const auditInserts: Row[] = [];
let auditError: { code?: string; message: string } | null = null;
const upsertSettings = vi.fn();
const updateShops = vi.fn();
const requirePermission = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      "user-agent": "vitest",
    }),
}));
vi.mock("@/lib/admin/require-admin", () => ({
  requirePermission: (...a: unknown[]) => requirePermission(...a),
}));
vi.mock("@/lib/admin/logger", () => ({
  logEvent: vi.fn(),
  logAdminAction: vi.fn(),
}));
vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    from: (table: string) => {
      if (table === "admin_audit_log") {
        return {
          insert: async (row: Row) => {
            if (auditError) return { error: auditError };
            auditInserts.push(row);
            return { error: null };
          },
        };
      }
      if (table === "app_settings") return { upsert: upsertSettings };
      if (table === "shops") {
        return {
          update: (v: Row) => ({ eq: () => ({ not: () => updateShops(v) }) }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  }),
}));

const { auditFirst, recordSecurityEvent, AUDIT_UNAVAILABLE_MESSAGE } =
  await import("@/lib/admin/audit");
const { saveBillingSettings } = await import("@/app/admin/settings/_actions");
const { restoreShop } = await import("@/app/admin/shops/_actions");

const CTX = { adminId: "admin-1", role: "super_admin" as const };
const SHOP = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  auditInserts.length = 0;
  auditError = null;
  upsertSettings.mockReset();
  updateShops.mockReset();
  requirePermission.mockReset();
  requirePermission.mockResolvedValue({
    adminId: "admin-1",
    role: "super_admin",
    email: null,
    fullName: null,
    lastSignInAt: null,
  });
});

describe("auditFirst", () => {
  it("writes the record, with the request's IP and user agent, before returning", async () => {
    const gate = await auditFirst(CTX, {
      action: "x.changed",
      targetType: "t",
      targetId: "1",
      after: { a: 1 },
    });
    expect(gate.ok).toBe(true);
    expect(auditInserts[0]).toMatchObject({
      action: "x.changed",
      admin_id: "admin-1",
      admin_role: "super_admin",
      ip_address: "203.0.113.9",
      user_agent: "vitest",
    });
  });

  it("refuses when the record cannot be written", async () => {
    auditError = { message: "db down" };
    const gate = await auditFirst(CTX, { action: "x.changed" });
    expect(gate).toEqual({ ok: false, error: AUDIT_UNAVAILABLE_MESSAGE });
  });

  it("failed() appends an .failed follow-up for the same target", async () => {
    const gate = await auditFirst(CTX, {
      action: "x.changed",
      targetType: "t",
      targetId: "1",
    });
    if (!gate.ok) throw new Error("expected ok");
    await gate.failed();
    expect(auditInserts.map((r) => r.action)).toEqual([
      "x.changed",
      "x.changed.failed",
    ]);
    expect(auditInserts[1]).toMatchObject({
      target_id: "1",
      severity: "warning",
    });
  });

  it("never stores secret-looking values", async () => {
    await auditFirst(CTX, {
      action: "x",
      after: { api_key: "sk-123", ok: true },
    });
    expect(auditInserts[0].after_value).toEqual({
      api_key: "[redacted]",
      ok: true,
    });
  });
});

describe("recordSecurityEvent", () => {
  const evt = {
    userId: "u1",
    role: null,
    action: "admin.access_denied" as const,
    targetType: "permission",
    targetId: "billing.manage@2026-12-09T10",
  };

  it("records a denied-access event", async () => {
    await recordSecurityEvent(evt);
    expect(auditInserts[0]).toMatchObject({
      admin_id: "u1",
      admin_role: null,
      action: "admin.access_denied",
    });
  });

  it("treats a duplicate (unique-index violation) as a silent no-op", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    auditError = { code: "23505", message: "duplicate key" };
    await expect(recordSecurityEvent(evt)).resolves.toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("never throws on other failures, so it cannot break the request it describes", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    auditError = { code: "XX000", message: "boom" };
    await expect(recordSecurityEvent(evt)).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("audit-first actions: no audit record, no change", () => {
  it("saveBillingSettings does not touch app_settings when the audit write fails", async () => {
    auditError = { message: "db down" };
    const r = await saveBillingSettings(5);
    expect(r).toEqual({ ok: false, error: AUDIT_UNAVAILABLE_MESSAGE });
    expect(upsertSettings).not.toHaveBeenCalled();
  });

  it("saveBillingSettings audits first, then saves", async () => {
    upsertSettings.mockResolvedValue({ error: null });
    const r = await saveBillingSettings(5);
    expect(r).toEqual({ ok: true });
    expect(auditInserts.map((x) => x.action)).toEqual([
      "settings.billing_changed",
    ]);
    expect(auditInserts[0].after_value).toEqual({ grace_days: 5 });
  });

  it("a save that fails after auditing leaves a .failed follow-up", async () => {
    upsertSettings.mockResolvedValue({ error: { message: "constraint" } });
    const r = await saveBillingSettings(5);
    expect(r.ok).toBe(false);
    expect(auditInserts.map((x) => x.action)).toEqual([
      "settings.billing_changed",
      "settings.billing_changed.failed",
    ]);
  });

  it("restoreShop does not restore when the audit write fails", async () => {
    auditError = { message: "db down" };
    const r = await restoreShop(SHOP);
    expect(r).toEqual({ ok: false, message: AUDIT_UNAVAILABLE_MESSAGE });
    expect(updateShops).not.toHaveBeenCalled();
  });

  it("restoreShop audits, then restores", async () => {
    updateShops.mockResolvedValue({ error: null });
    const r = await restoreShop(SHOP);
    expect(r.ok).toBe(true);
    expect(auditInserts[0]).toMatchObject({
      action: "business.restored",
      target_id: SHOP,
    });
    expect(updateShops).toHaveBeenCalledWith({
      deleted_at: null,
      deleted_by: null,
    });
  });
});
