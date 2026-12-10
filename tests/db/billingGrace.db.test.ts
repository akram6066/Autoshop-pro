/**
 * PGlite regression suite for 20261208160000_billing_grace_period.sql: a paid plan keeps its
 * paid limits for the grace window after its period ends, then drops to Free; the window is a
 * setting; cancelled plans get none.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { createBillingChain, U_PRO } from "./billingChain";

let open: PGlite | null = null;

async function create(): Promise<PGlite> {
  const pg = await createBillingChain([
    "20261208105000_enforce_plan_limits.sql",
    "20261208120000_expiry_ledger_events.sql",
    "20261208160000_billing_grace_period.sql",
  ]);
  open = pg;
  return pg;
}

const setEnd = (pg: PGlite, ago: string, status = "active") =>
  pg.exec(
    `UPDATE public.subscriptions SET status = '${status}', current_period_end = now() - interval '${ago}'
      WHERE user_id = '${U_PRO}'`,
  );

const ent = async (pg: PGlite) =>
  (
    await pg.query<{
      effective_status: string;
      is_paid_entitled: boolean;
      in_grace_period: boolean;
      max_products_per_shop: number;
    }>(`SELECT * FROM public._resolve_user_entitlement_internal('${U_PRO}')`)
  ).rows[0];

afterEach(async () => {
  await open?.close();
  open = null;
});

describe("billing grace period", () => {
  it("defaults to 3 days", async () => {
    const pg = await create();
    const r = await pg.query<{ d: number }>(
      `SELECT extract(day FROM public._billing_grace())::int AS d`,
    );
    expect(r.rows[0].d).toBe(3);
  });

  it("inside the window: still paid, flagged as in grace, Pro limits", async () => {
    const pg = await create();
    await setEnd(pg, "1 day");
    expect(await ent(pg)).toMatchObject({
      effective_status: "active",
      is_paid_entitled: true,
      in_grace_period: true,
      max_products_per_shop: 300,
    });
  });

  it("before the period ends: not in grace", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.subscriptions SET current_period_end = now() + interval '5 days' WHERE user_id = '${U_PRO}'`,
    );
    expect(await ent(pg)).toMatchObject({
      is_paid_entitled: true,
      in_grace_period: false,
    });
  });

  it("after the window: Free limits, not paid", async () => {
    const pg = await create();
    await setEnd(pg, "4 days");
    expect(await ent(pg)).toMatchObject({
      effective_status: "expired",
      is_paid_entitled: false,
      in_grace_period: false,
      max_products_per_shop: 50,
    });
  });

  it("the window is a setting (0 = none, longer works)", async () => {
    const pg = await create();
    await setEnd(pg, "1 day");
    await pg.exec(
      `UPDATE public.app_settings SET value = '{"grace_days": 0}' WHERE key = 'billing'`,
    );
    expect((await ent(pg)).is_paid_entitled).toBe(false);
    await pg.exec(
      `UPDATE public.app_settings SET value = '{"grace_days": 10}' WHERE key = 'billing'`,
    );
    expect((await ent(pg)).is_paid_entitled).toBe(true);
  });

  it("a bad or missing setting falls back to 3 days and is capped at 30", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.app_settings SET value = '{"grace_days": "abc"}' WHERE key = 'billing'`,
    );
    expect(
      (
        await pg.query<{ d: number }>(
          `SELECT extract(day FROM public._billing_grace())::int AS d`,
        )
      ).rows[0].d,
    ).toBe(3);
    await pg.exec(
      `UPDATE public.app_settings SET value = '{"grace_days": 999}' WHERE key = 'billing'`,
    );
    expect(
      (
        await pg.query<{ d: number }>(
          `SELECT extract(day FROM public._billing_grace())::int AS d`,
        )
      ).rows[0].d,
    ).toBe(30);
    await pg.exec(`DELETE FROM public.app_settings WHERE key = 'billing'`);
    expect(
      (
        await pg.query<{ d: number }>(
          `SELECT extract(day FROM public._billing_grace())::int AS d`,
        )
      ).rows[0].d,
    ).toBe(3);
  });

  it("a cancelled plan gets no grace", async () => {
    const pg = await create();
    await setEnd(pg, "1 hour", "cancelled");
    expect((await ent(pg)).is_paid_entitled).toBe(false);
  });

  it("the expiry job leaves a plan in grace alone and expires it after the window", async () => {
    const pg = await create();
    await setEnd(pg, "1 day");
    await pg.exec(`SELECT public.expire_stale_subscriptions()`);
    let s = await pg.query<{ status: string }>(
      `SELECT status FROM public.subscriptions WHERE user_id = '${U_PRO}'`,
    );
    expect(s.rows[0].status).toBe("active");
    await setEnd(pg, "4 days");
    await pg.exec(`SELECT public.expire_stale_subscriptions()`);
    s = await pg.query<{ status: string }>(
      `SELECT status FROM public.subscriptions WHERE user_id = '${U_PRO}'`,
    );
    expect(s.rows[0].status).toBe("expired");
  });

  it("the grace helper is not callable by clients", async () => {
    const pg = await create();
    const r = await pg.query<{ ok: boolean }>(
      `SELECT has_function_privilege('authenticated', 'public._billing_grace()', 'EXECUTE') AS ok`,
    );
    expect(r.rows[0].ok).toBe(false);
  });
});
