/**
 * 20261209130000_revenue_backed_by_payments.sql: MRR counts only subscriptions backed by a
 * completed payment; hand-activated paid plans are reported separately and never as revenue.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const ADMIN = ID(9921);
const PAID = ID(9922); // activated by a real payment
const MANUAL = ID(9923); // activated by an admin, no payment
const STALE = ID(9924); // paid long ago, period since extended by hand
let db: TestDb;

interface Overview {
  subscriptions: { active: number; unbacked: number };
  paidMix: Array<{ plan: string; cycle: string; count: number }>;
  revenue: { total: number };
}

async function overview(): Promise<Overview> {
  const r = await runAs<{ o: Overview }>(
    db,
    "service_role",
    null,
    "SELECT public.admin_dashboard_overview($1, NULL, NULL) AS o",
    [ADMIN],
  );
  if (r.error) throw new Error(r.error);
  return r.rows![0].o;
}

const activate = (user: string) =>
  db.query(
    `UPDATE public.subscriptions SET status = 'active', is_admin_override = false, billing_cycle = 'monthly',
            current_period_end = now() + interval '10 days',
            plan_id = (SELECT id FROM public.subscription_plans WHERE name = 'pro')
      WHERE user_id = $1`,
    [user],
  );

const pay = (user: string, daysAgo: number, n: number) =>
  db.query(
    `INSERT INTO public.mpesa_payments (user_id, amount_kes, phone_number, status, completed_at, target_plan_name, billing_cycle, mpesa_receipt_number)
     VALUES ($1, 1000, '254700000000', 'completed', now() - make_interval(days => $2), 'pro', 'monthly', $3)`,
    [user, daysAgo, `RCPT${n}`],
  );

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [ADMIN, "admin-rev@test.local"],
    [PAID, "paid-rev@test.local"],
    [MANUAL, "manual-rev@test.local"],
    [STALE, "stale-rev@test.local"],
  ]);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.platform_admins (user_id, role) VALUES ($1, 'super_admin')",
    [ADMIN],
  );
  await activate(PAID);
  await activate(MANUAL);
  await activate(STALE);
  await pay(PAID, 3, 1);
  await pay(STALE, 90, 2);
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("MRR is backed by collected payments", () => {
  it("only the subscription with a payment inside its period counts toward recurring revenue", async () => {
    const o = await overview();
    const counted = o.paidMix.reduce((s, r) => s + r.count, 0);
    expect(counted).toBe(1);
    expect(o.paidMix[0]).toMatchObject({
      plan: "pro",
      cycle: "monthly",
      count: 1,
    });
    expect(o.revenue.total).toBe(2000); // the two completed payments; the manual activation adds nothing
  });

  it("hand-activated and long-unpaid paid plans are reported as unbacked, still counted as active", async () => {
    const o = await overview();
    expect(o.subscriptions.active).toBe(3);
    expect(o.subscriptions.unbacked).toBe(2);
  });

  it("a payment made now moves a subscription from unbacked into recurring revenue", async () => {
    await db.asAdmin();
    await pay(MANUAL, 0, 3);
    const o = await overview();
    expect(o.paidMix.reduce((s, r) => s + r.count, 0)).toBe(2);
    expect(o.subscriptions.unbacked).toBe(1);
  });

  it("failed or pending payments never back a subscription", async () => {
    await db.asAdmin();
    await db.query(
      `INSERT INTO public.mpesa_payments (user_id, amount_kes, phone_number, status, created_at, target_plan_name, billing_cycle)
       VALUES ($1, 1000, '254700000000', 'pending', now(), 'pro', 'monthly')`,
      [STALE],
    );
    const o = await overview();
    expect(o.subscriptions.unbacked).toBe(1); // STALE still unbacked
  });

  it("the helper is not callable by signed-in users", async () => {
    const r = await runAs(
      db,
      "authenticated",
      PAID,
      "SELECT public._sub_payment_backed($1, 'monthly')",
      [PAID],
    );
    expect(r.error).toMatch(/permission denied/i);
  });
});
