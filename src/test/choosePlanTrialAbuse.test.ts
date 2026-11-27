/**
 * choosePlan: no repeated free trials, no overwriting an active paid
 * subscription, no touching admin-managed plans.
 *
 * Part 1 is the pure decision table (lib/subscription/planChange).
 * Part 2 drives the real server action against a stateful fake database so
 * the multi-step abuse loops are exercised end to end.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const NOW = new Date("2026-11-14T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (offsetDays: number) =>
  new Date(NOW.getTime() + offsetDays * DAY).toISOString();

import {
  decidePlanChange,
  type CurrentSubscription,
  type PlanChangeRequest,
} from "@/lib/subscription/planChange";

const sub = (over: Partial<CurrentSubscription> = {}): CurrentSubscription => ({
  id: "sub-1",
  status: "trial",
  plan_id: "plan-trial",
  trial_ends_at: null,
  current_period_end: null,
  is_admin_override: false,
  trial_billing_initiated_at: null,
  ...over,
});
const req = (over: Partial<PlanChangeRequest> = {}): PlanChangeRequest => ({
  sub: sub(),
  targetPlanId: "plan-pro",
  targetPlanName: "pro",
  targetIsFree: false,
  trialEnabled: true,
  trialDays: 30,
  billingPhone: "254700000000",
  billingCycle: "monthly",
  now: NOW,
  ...over,
});

describe("decidePlanChange", () => {
  it("grants a first trial once, for the configured days", () => {
    const d = decidePlanChange(req());
    expect(d.kind).toBe("apply");
    if (d.kind !== "apply") return;
    expect(d.patch).toMatchObject({
      plan_id: "plan-pro",
      status: "trial",
      trial_ends_at: iso(30),
      billing_phone: "254700000000",
      auto_bill_at_end: true,
    });
  });

  it("denies a new trial to an EXPIRED subscription and sends it to billing, with no write", () => {
    const d = decidePlanChange(
      req({ sub: sub({ status: "expired", trial_ends_at: iso(-40) }) }),
    );
    expect(d).toEqual({
      kind: "deny",
      reason: "payment_required",
      redirectTo: "/billing?plan=pro",
    });
  });

  it("denies a new trial when a trial ended but the sweep has not run yet", () => {
    const d = decidePlanChange(
      req({ sub: sub({ status: "trial", trial_ends_at: iso(-1) }) }),
    );
    expect(d.kind).toBe("deny");
  });

  it("denies when billing was already initiated for a trial", () => {
    const d = decidePlanChange(
      req({ sub: sub({ trial_billing_initiated_at: iso(-3) }) }),
    );
    expect(d.kind).toBe("deny");
  });

  it("denies a trial to anyone who ever had a paid period", () => {
    const d = decidePlanChange(
      req({ sub: sub({ status: "trial", current_period_end: iso(-100) }) }),
    );
    expect(d.kind).toBe("deny");
  });

  it.each(["active", "cancelled"] as const)(
    "never touches a %s subscription whose paid period is still running",
    (status) => {
      for (const target of [
        req(),
        req({ targetIsFree: true, targetPlanName: "trial", targetPlanId: "t" }),
        req({ targetPlanName: "ultra_pro", targetPlanId: "u" }),
      ]) {
        const d = decidePlanChange({
          ...target,
          sub: sub({
            status,
            current_period_end: iso(10),
            plan_id: "plan-pro",
          }),
        });
        expect(d).toEqual({
          kind: "deny",
          reason: "paid_active",
          redirectTo: "/billing",
        });
      }
    },
  );

  it("an active subscription whose period has ended is treated as lapsed (no free trial)", () => {
    const d = decidePlanChange(
      req({ sub: sub({ status: "active", current_period_end: iso(-1) }) }),
    );
    expect(d.kind).toBe("deny");
    if (d.kind === "deny") expect(d.reason).toBe("payment_required");
  });

  it("never touches admin overrides or free-access subscriptions", () => {
    for (const s of [
      sub({ is_admin_override: true, status: "active" }),
      sub({ status: "free" }),
    ]) {
      const d = decidePlanChange(req({ sub: s }));
      expect(d).toMatchObject({ kind: "deny", reason: "managed" });
    }
  });

  it("denies when there is no subscription row", () => {
    expect(decidePlanChange(req({ sub: null }))).toMatchObject({
      kind: "deny",
      reason: "no_subscription",
    });
  });

  it("switching paid plans inside a running trial keeps the end date (no extension)", () => {
    const d = decidePlanChange(
      req({
        targetPlanName: "ultra_pro",
        targetPlanId: "plan-ultra",
        sub: sub({
          plan_id: "plan-pro",
          trial_ends_at: iso(5),
        }),
      }),
    );
    expect(d.kind).toBe("apply");
    if (d.kind !== "apply") return;
    expect(d.patch).not.toHaveProperty("trial_ends_at");
    expect(d.patch).toMatchObject({ plan_id: "plan-ultra", status: "trial" });
  });

  it("choosing the free plan never clears trial_ends_at", () => {
    const d = decidePlanChange(
      req({
        targetIsFree: true,
        targetPlanName: "trial",
        targetPlanId: "plan-trial",
        sub: sub({ plan_id: "plan-pro", trial_ends_at: iso(5) }),
      }),
    );
    expect(d.kind).toBe("apply");
    if (d.kind !== "apply") return;
    expect(d.patch).not.toHaveProperty("trial_ends_at");
    expect(d.patch).toMatchObject({
      status: "trial",
      auto_bill_at_end: false,
      billing_phone: null,
    });
  });

  it("with trials switched off the plan is chosen but nothing is granted", () => {
    const d = decidePlanChange(req({ trialEnabled: false }));
    expect(d.kind).toBe("apply");
    if (d.kind !== "apply") return;
    expect(d.patch).toMatchObject({
      status: "expired",
      auto_bill_at_end: false,
      billing_phone: null,
    });
    expect(d.patch).not.toHaveProperty("trial_ends_at");
  });

  it("an expired user may still move to the free plan (it grants nothing)", () => {
    const d = decidePlanChange(
      req({
        targetIsFree: true,
        targetPlanName: "trial",
        targetPlanId: "plan-trial",
        sub: sub({ status: "expired", trial_ends_at: iso(-40) }),
      }),
    );
    expect(d.kind).toBe("apply");
  });
});

// ─── the real server action, end to end ───────────────────────────────────────

type Row = CurrentSubscription & { user_id: string } & Record<string, unknown>;
let row: Row;
const writes: Array<Record<string, unknown>> = [];

const PLANS: Record<string, { id: string; price_kes: number }> = {
  trial: { id: "plan-trial", price_kes: 0 },
  pro: { id: "plan-pro", price_kes: 1000 },
  ultra_pro: { id: "plan-ultra", price_kes: 2500 },
  free_forever: { id: "plan-ff", price_kes: 0 },
};
let trialSetting = { enabled: true, days: 30 };
let currentUser: { id: string } | null = { id: "user-1" };
let raceStatus: string | null = null;

function builder(table: string) {
  const filters: Array<[string, unknown]> = [];
  let op: "select" | "update" = "select";
  let patch: Record<string, unknown> = {};
  const run = () => {
    if (table === "subscription_plans") {
      const name = filters.find(([k]) => k === "name")?.[1] as string;
      const p = PLANS[name];
      return { data: p ?? null, error: null };
    }
    if (table === "app_settings") {
      return { data: { value: trialSetting }, error: null };
    }
    if (table === "subscriptions" && op === "select") {
      return { data: { ...row }, error: null };
    }
    if (table === "subscriptions" && op === "update") {
      if (raceStatus !== null) row = { ...row, status: raceStatus as never };
      const ok = filters.every(([k, v]) => row[k] === v);
      if (!ok) return { data: [], error: null };
      writes.push(patch);
      row = { ...row, ...patch } as Row;
      return { data: [{ id: row.id }], error: null };
    }
    return { data: null, error: null };
  };
  const b: Record<string, unknown> = {
    select: () => b,
    update: (p: Record<string, unknown>) => {
      op = "update";
      patch = p;
      return b;
    },
    eq: (k: string, v: unknown) => {
      filters.push([k, v]);
      return b;
    },
    single: () => Promise.resolve(run()),
    then: (res: (v: unknown) => void) => res(run()),
  };
  return b;
}
vi.mock("@/lib/admin/db", () => ({ adminDb: () => ({ from: builder }) }));
vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => ({
    auth: { getUser: async () => ({ data: { user: currentUser } }) },
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));

import { choosePlan } from "@/app/(auth)/choose-plan/_actions";

async function choose(
  plan: string,
  phone?: string,
  cycle: "monthly" | "annual" = "monthly",
): Promise<string> {
  try {
    await choosePlan(plan, phone, cycle);
  } catch (e) {
    return (e as Error).message.replace("REDIRECT:", "");
  }
  throw new Error("choosePlan did not redirect");
}

const baseRow = (over: Partial<Row> = {}): Row => ({
  ...sub(),
  user_id: "user-1",
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  writes.length = 0;
  trialSetting = { enabled: true, days: 30 };
  currentUser = { id: "user-1" };
  raceStatus = null;
  row = baseRow();
});

describe("choosePlan against a stateful subscription", () => {
  it("first paid-plan selection gets one trial", async () => {
    expect(await choose("pro", "0700000000")).toBe("/dashboard");
    expect(row).toMatchObject({
      status: "trial",
      plan_id: "plan-pro",
      trial_ends_at: iso(30),
      billing_phone: "254700000000",
      auto_bill_at_end: true,
    });
  });

  it("ABUSE: an expired user cannot get a fresh Pro trial by calling choosePlan again", async () => {
    row = baseRow({
      status: "expired",
      plan_id: "plan-pro",
      trial_ends_at: iso(-45),
      trial_billing_initiated_at: iso(-15),
    });
    const before = { ...row };
    for (let i = 0; i < 3; i++) {
      expect(await choose("pro")).toBe("/billing?plan=pro");
      expect(await choose("ultra_pro")).toBe("/billing?plan=ultra_pro");
    }
    expect(row).toEqual(before);
    expect(writes).toHaveLength(0);
  });

  it("ABUSE: an ACTIVE paid subscription is never overwritten (not by a trial, a plan switch or the free plan)", async () => {
    row = baseRow({
      status: "active",
      plan_id: "plan-pro",
      current_period_end: iso(20),
      trial_ends_at: iso(-10),
      billing_cycle: "annual",
    });
    const before = { ...row };
    expect(await choose("pro")).toBe("/billing");
    expect(await choose("ultra_pro")).toBe("/billing");
    expect(await choose("trial")).toBe("/billing");
    expect(row).toEqual(before);
    expect(writes).toHaveLength(0);
  });

  it("ABUSE: a cancelled-but-paid-up subscription keeps its period", async () => {
    row = baseRow({
      status: "cancelled",
      plan_id: "plan-pro",
      current_period_end: iso(12),
    });
    const before = { ...row };
    expect(await choose("pro")).toBe("/billing");
    expect(row).toEqual(before);
  });

  it("ABUSE: admin-managed and free-forever subscriptions are untouched", async () => {
    row = baseRow({
      status: "free",
      plan_id: "plan-ff",
      is_admin_override: true,
    });
    const before = { ...row };
    expect(await choose("pro")).toBe("/dashboard");
    expect(await choose("trial")).toBe("/dashboard");
    expect(row).toEqual(before);
  });

  it("ABUSE: trial -> free -> trial cannot restart the trial", async () => {
    // signup trial that has already run out
    row = baseRow({
      status: "trial",
      plan_id: "plan-pro",
      trial_ends_at: iso(-2),
    });
    expect(await choose("trial")).toBe("/dashboard"); // free plan is allowed
    expect(row.plan_id).toBe("plan-trial");
    expect(row.trial_ends_at).toBe(iso(-2)); // history kept
    // ...but a fresh Pro trial is not
    expect(await choose("pro")).toBe("/billing?plan=pro");
    expect(row.plan_id).toBe("plan-trial");
  });

  it("ABUSE: choosing again inside a running trial does not extend it", async () => {
    row = baseRow({
      status: "trial",
      plan_id: "plan-pro",
      trial_ends_at: iso(4),
    });
    expect(await choose("ultra_pro")).toBe("/dashboard");
    expect(row.plan_id).toBe("plan-ultra");
    expect(row.trial_ends_at).toBe(iso(4));
    vi.setSystemTime(new Date(NOW.getTime() + 2 * DAY));
    expect(await choose("pro")).toBe("/dashboard");
    expect(row.trial_ends_at).toBe(iso(4)); // still the original date
  });

  it("repeated calls in a row never reset trial_ends_at", async () => {
    expect(await choose("pro")).toBe("/dashboard");
    const first = row.trial_ends_at;
    vi.setSystemTime(new Date(NOW.getTime() + 10 * DAY));
    expect(await choose("pro")).toBe("/dashboard");
    expect(row.trial_ends_at).toBe(first);
  });

  it("a paid-trial user who already paid once (period history) gets no new trial", async () => {
    row = baseRow({
      status: "expired",
      plan_id: "plan-pro",
      trial_ends_at: null,
      current_period_end: iso(-60),
    });
    expect(await choose("pro")).toBe("/billing?plan=pro");
    expect(writes).toHaveLength(0);
  });

  it("with trials disabled the plan is chosen but access stays expired", async () => {
    trialSetting = { enabled: false, days: 30 };
    expect(await choose("pro")).toBe("/dashboard");
    expect(row).toMatchObject({ status: "expired", plan_id: "plan-pro" });
    expect(row.trial_ends_at).toBeNull();
  });

  it("the free plan stays available and does not grant a trial", async () => {
    expect(await choose("trial")).toBe("/dashboard");
    expect(row).toMatchObject({ status: "trial", plan_id: "plan-trial" });
    expect(row.trial_ends_at).toBeNull();
  });

  it("a concurrent change between the read and the write loses safely (no overwrite)", async () => {
    row = baseRow({ status: "trial", trial_ends_at: null });
    raceStatus = "active"; // another request activated the plan mid-flight
    expect(await choose("pro")).toBe("/choose-plan");
    expect(row.status).toBe("active");
    expect(writes).toHaveLength(0);
  });

  it("free_forever (admin-only) and unknown plans are still refused", async () => {
    expect(await choose("free_forever")).toBe("/choose-plan");
    expect(await choose("enterprise")).toBe("/choose-plan");
    expect(writes).toHaveLength(0);
  });

  it("an unauthenticated caller is sent to sign-in", async () => {
    currentUser = null;
    expect(await choose("pro")).toBe("/login");
    expect(writes).toHaveLength(0);
  });

  it("an invalid billing cycle is normalised, not stored raw", async () => {
    await choose("pro", undefined, "weekly" as never);
    expect(row.billing_cycle).toBe("monthly");
  });
});
