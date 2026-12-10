/**
 * PGlite regression suite for 20261208110000_billing_ledger_on_payment.sql:
 * a confirmed M-Pesa payment writes one immutable invoice and one ledger event,
 * a repeated callback adds nothing, and a ledger failure never blocks activation.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { createBillingChain, U_FREE } from "./billingChain";

let open: PGlite | null = null;

async function create(): Promise<PGlite> {
  const pg = await createBillingChain([
    "20261208110000_billing_ledger_on_payment.sql",
    "20261208120000_expiry_ledger_events.sql",
  ]);
  open = pg;
  return pg;
}

async function pendingPayment(
  pg: PGlite,
  checkoutId: string,
  amount = 1000,
  plan = "pro",
): Promise<string> {
  const r = await pg.query<{ id: string }>(
    `INSERT INTO public.mpesa_payments
       (user_id, subscription_id, checkout_request_id, amount_kes, phone_number, status, push_state, target_plan_name, billing_cycle)
     SELECT user_id, id, '${checkoutId}', ${amount}, '254700000001', 'pending', 'accepted', '${plan}', 'monthly'
       FROM public.subscriptions WHERE user_id = '${U_FREE}'
     RETURNING id`,
  );
  return r.rows[0].id;
}

const confirm = async (
  pg: PGlite,
  checkoutId: string,
  receipt: string,
  amount = 1000,
) => {
  const r = await pg.query<{ r: { outcome: string } }>(
    `SELECT public.confirm_mpesa_payment('${checkoutId}', 0, NULL, 'ok', '${receipt}', ${amount}, '254700000001') AS r`,
  );
  return r.rows[0].r.outcome;
};

afterEach(async () => {
  await open?.close();
  open = null;
});

describe("billing ledger on payment confirmation", () => {
  it("writes one invoice and one event for a confirmed payment", async () => {
    const pg = await create();
    const pid = await pendingPayment(pg, "co_1");
    expect(await confirm(pg, "co_1", "RCPT1")).toBe("activated");

    const inv = await pg.query<{
      invoice_number: string;
      plan_name: string;
      total_paid_kes: number;
      status: string;
      mpesa_receipt_number: string;
    }>(`SELECT * FROM public.billing_invoices WHERE payment_id = '${pid}'`);
    expect(inv.rows).toHaveLength(1);
    expect(inv.rows[0]).toMatchObject({
      plan_name: "pro",
      total_paid_kes: 1000,
      status: "paid",
      mpesa_receipt_number: "RCPT1",
    });
    expect(inv.rows[0].invoice_number).toMatch(/^KZV-\d{4}-\d{6}$/);

    const ev = await pg.query<{
      event_type: string;
      actor_type: string;
      to_status: string;
    }>(`SELECT * FROM public.subscription_events WHERE payment_id = '${pid}'`);
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0]).toMatchObject({
      event_type: "payment_activated",
      actor_type: "mpesa",
      to_status: "active",
    });
  });

  it("a repeated callback does not create a second invoice or event", async () => {
    const pg = await create();
    const pid = await pendingPayment(pg, "co_2");
    await confirm(pg, "co_2", "RCPT2");
    expect(await confirm(pg, "co_2", "RCPT2")).toBe("already_processed");
    const n = await pg.query<{ i: number; e: number }>(
      `SELECT (SELECT count(*)::int FROM public.billing_invoices WHERE payment_id = '${pid}') AS i,
              (SELECT count(*)::int FROM public.subscription_events WHERE payment_id = '${pid}') AS e`,
    );
    expect(n.rows[0]).toEqual({ i: 1, e: 1 });
  });

  it("invoice numbers increase per payment", async () => {
    const pg = await create();
    await pendingPayment(pg, "co_a");
    await confirm(pg, "co_a", "RCPTA");
    await pg.exec(
      `UPDATE public.subscriptions SET current_period_end = now() + interval '1 day' WHERE user_id = '${U_FREE}'`,
    );
    await pendingPayment(pg, "co_b");
    await confirm(pg, "co_b", "RCPTB");
    const r = await pg.query<{ invoice_number: string }>(
      `SELECT invoice_number FROM public.billing_invoices ORDER BY invoice_number`,
    );
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0].invoice_number < r.rows[1].invoice_number).toBe(true);
  });

  it("a ledger failure never blocks or undoes the activation", async () => {
    const pg = await create();
    await pg.exec(
      `ALTER TABLE public.billing_invoices ADD CONSTRAINT zz_break CHECK (false) NOT VALID`,
    );
    const pid = await pendingPayment(pg, "co_3");
    expect(await confirm(pg, "co_3", "RCPT3")).toBe("activated");
    const st = await pg.query<{ status: string }>(
      `SELECT status FROM public.mpesa_payments WHERE id = '${pid}'`,
    );
    expect(st.rows[0].status).toBe("completed");
    const sub = await pg.query<{ status: string }>(
      `SELECT status FROM public.subscriptions WHERE user_id = '${U_FREE}'`,
    );
    expect(sub.rows[0].status).toBe("active");
  });

  it("clients cannot call confirm_mpesa_payment", async () => {
    const pg = await create();
    const r = await pg.query<{ ok: boolean }>(
      `SELECT has_function_privilege('authenticated', 'public.confirm_mpesa_payment(text,integer,text,text,text,numeric,text)', 'EXECUTE') AS ok`,
    );
    expect(r.rows[0].ok).toBe(false);
  });
});

describe("billing ledger on expiry", () => {
  const lapse = (pg: PGlite, status = "active") =>
    pg.exec(
      `UPDATE public.subscriptions SET status = '${status}', current_period_end = now() - interval '2 days', is_admin_override = false
        WHERE user_id = '${U_FREE}'`,
    );
  const expiredEvents = async (pg: PGlite) =>
    (
      await pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.subscription_events WHERE user_id = '${U_FREE}' AND event_type = 'expired'`,
      )
    ).rows[0].n;

  it("records one system 'expired' event per expired subscription", async () => {
    const pg = await create();
    await lapse(pg);
    await pg.exec(`SELECT public.expire_stale_subscriptions()`);
    expect(await expiredEvents(pg)).toBe(1);
    const ev = await pg.query<{
      actor_type: string;
      from_status: string;
      to_status: string;
    }>(
      `SELECT actor_type, from_status, to_status FROM public.subscription_events WHERE user_id = '${U_FREE}' AND event_type = 'expired'`,
    );
    expect(ev.rows[0]).toEqual({
      actor_type: "system",
      from_status: "active",
      to_status: "expired",
    });
  });

  it("running the job again adds nothing", async () => {
    const pg = await create();
    await lapse(pg);
    await pg.exec(`SELECT public.expire_stale_subscriptions()`);
    await pg.exec(`SELECT public.expire_stale_subscriptions()`);
    expect(await expiredEvents(pg)).toBe(1);
  });

  it("a ledger failure never stops the expiry", async () => {
    const pg = await create();
    await pg.exec(
      `ALTER TABLE public.subscription_events ADD CONSTRAINT zz_break CHECK (false) NOT VALID`,
    );
    await lapse(pg);
    await pg.exec(`SELECT public.expire_stale_subscriptions()`);
    const sub = await pg.query<{ status: string }>(
      `SELECT status FROM public.subscriptions WHERE user_id = '${U_FREE}'`,
    );
    expect(sub.rows[0].status).toBe("expired");
  });
});
