// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasPermission,
  type AdminRole,
  type Permission,
} from "@/lib/admin/permissions";

type Row = Record<string, unknown>;
let role: AdminRole = "super_admin";
let sub: Row | null = null;
let auditOk = true;
const audits: Row[] = [];
const subUpdates: Row[] = [];
const activatePlan = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/admin/require-admin", () => ({
  requirePermission: async (p: Permission) => {
    if (!hasPermission(role, p)) throw new Error("Forbidden");
    return { adminId: "admin-1", role };
  },
}));
vi.mock("@/lib/admin/audit", () => ({
  auditFirst: async (_c: unknown, e: Row) => {
    if (!auditOk) return { ok: false, error: "audit unavailable" };
    audits.push(e);
    return {
      ok: true,
      failed: async () => {
        audits.push({ action: `${e.action}.failed` });
      },
    };
  },
}));
vi.mock("@/lib/subscription/events", () => ({
  snapshotSubscription: async () => ({
    id: "s1",
    status: "trial",
    plan_id: "p1",
  }),
  recordSubscriptionEvent: vi.fn(),
}));
vi.mock("@/app/admin/subscriptions/_actions", () => ({
  activatePlan: (...a: unknown[]) => activatePlan(...a),
}));
vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    rpc: async () => ({
      data: {
        shop: { name: "Acme Ltd" },
        owner: { email: "o@x.test" },
        contact: {},
        subscription: {},
        counts: {},
        inventory: {},
        categories: [],
        members: [],
        lastActivityAt: null,
        recentSales: [{ secret: "no" }],
        payments: [{ receipt: "R1" }],
      },
      error: null,
    }),
    from: (table: string) => {
      if (table === "shops")
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { billing_owner_id: "owner-1" },
              }),
            }),
          }),
        };
      if (table === "subscriptions") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: sub }) }),
          }),
          update: (v: Row) => ({
            eq: () => ({
              eq: async () => {
                subUpdates.push(v);
                return { error: null };
              },
            }),
          }),
        };
      }
      throw new Error(`unexpected ${table}`);
    },
  }),
}));

const SHOP = "11111111-1111-4111-8111-111111111111";
const { changeBusinessPlan, adjustBusinessTrial } =
  await import("@/app/admin/shops/[id]/_actions");
const { GET } = await import("@/app/admin/shops/[id]/export/route");

const inDays = (d: number) =>
  new Date(Date.now() + d * 86_400_000).toISOString();

beforeEach(() => {
  role = "super_admin";
  auditOk = true;
  audits.length = 0;
  subUpdates.length = 0;
  activatePlan.mockReset();
  activatePlan.mockResolvedValue({ ok: true });
  sub = { status: "trial", plan_id: "p1", trial_ends_at: inDays(10) };
});

describe("changeBusinessPlan", () => {
  it("resolves the owner on the server and passes the reason through", async () => {
    expect(
      await changeBusinessPlan(SHOP, "pro", 3, "Goodwill after outage"),
    ).toEqual({ ok: true });
    expect(activatePlan).toHaveBeenCalledWith(
      "owner-1",
      "pro",
      3,
      "Goodwill after outage",
    );
  });
  it.each([
    ["pro", 0, "a good reason"],
    ["gold", 1, "a good reason"],
    ["pro", 1, "no"],
    ["pro", 61, "a good reason"],
  ])("rejects %s/%s/%s", async (p, m, r) => {
    expect((await changeBusinessPlan(SHOP, p, m, r)).ok).toBe(false);
    expect(activatePlan).not.toHaveBeenCalled();
  });
  it("is refused for roles without billing.manage", async () => {
    role = "support_admin";
    await expect(
      changeBusinessPlan(SHOP, "pro", 1, "a good reason"),
    ).rejects.toThrow("Forbidden");
    expect(activatePlan).not.toHaveBeenCalled();
  });
});

describe("adjustBusinessTrial", () => {
  it("extends: audits first, then updates the end date", async () => {
    expect(
      (await adjustBusinessTrial(SHOP, 7, "Customer onboarding delay")).ok,
    ).toBe(true);
    expect(audits[0]).toMatchObject({
      action: "subscription.trial_extended",
      reason: "Customer onboarding delay",
    });
    const end = new Date(String(subUpdates[0].trial_ends_at)).getTime();
    expect(Math.round((end - Date.now()) / 86_400_000)).toBe(17);
  });
  it("shortens, with its own audit action", async () => {
    expect(
      (await adjustBusinessTrial(SHOP, -5, "Abuse of free trial")).ok,
    ).toBe(true);
    expect(audits[0].action).toBe("subscription.trial_shortened");
    expect(
      Math.round(
        (new Date(String(subUpdates[0].trial_ends_at)).getTime() - Date.now()) /
          86_400_000,
      ),
    ).toBe(5);
  });
  it("refuses to shorten into the past, changing nothing", async () => {
    const r = await adjustBusinessTrial(SHOP, -10, "Abuse of free trial");
    expect(r.ok).toBe(false);
    expect(subUpdates).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
  it("refuses a business that is not on a trial", async () => {
    sub = { status: "active", plan_id: "p1", trial_ends_at: null };
    expect((await adjustBusinessTrial(SHOP, 5, "a good reason")).ok).toBe(
      false,
    );
    expect(subUpdates).toHaveLength(0);
  });
  it.each([0, 400, -400, 1.5])("rejects %s days", async (d) => {
    expect((await adjustBusinessTrial(SHOP, d, "a good reason")).ok).toBe(
      false,
    );
    expect(subUpdates).toHaveLength(0);
  });
  it("does nothing when the audit record cannot be written", async () => {
    auditOk = false;
    const r = await adjustBusinessTrial(SHOP, 3, "a good reason");
    expect(r).toEqual({ ok: false, error: "audit unavailable" });
    expect(subUpdates).toHaveLength(0);
  });
  it("is refused for roles without billing.manage", async () => {
    role = "technical_admin";
    await expect(adjustBusinessTrial(SHOP, 3, "a good reason")).rejects.toThrow(
      "Forbidden",
    );
  });
});

describe("business export", () => {
  const call = (id = SHOP) =>
    GET(new Request("http://x"), { params: Promise.resolve({ id }) });

  it("is a downloadable JSON file, audited, with no sales or payment rows", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="business-Acme-Ltd-11111111\.json"$/,
    );
    const body = await res.json();
    expect(Object.keys(body)).not.toContain("recentSales");
    expect(Object.keys(body)).not.toContain("payments");
    expect(audits[0]).toMatchObject({
      action: "business.exported",
      targetId: SHOP,
    });
  });
  it("is refused for a caller without businesses.view (every admin role has it; others are not admins)", async () => {
    vi.spyOn(
      await import("@/lib/admin/permissions"),
      "hasPermission",
    ).mockReturnValueOnce(false);
    expect((await call()).status).toBe(403);
  });
  it("rejects a malformed id", async () => {
    expect((await call("nope")).status).toBe(400);
  });
  it("is refused (503) when it cannot be audited", async () => {
    auditOk = false;
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("Acme");
  });
});
