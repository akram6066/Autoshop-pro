/**
 * PGlite regression suite for 20261208105000_enforce_plan_limits.sql:
 * every plan has a real cap, limits come from subscription_plans through the
 * entitlement resolver, and a lapsed plan falls back to the Free limits.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBillingChain,
  SHOP_GRANT,
  SHOP_PRO,
  U_PRO,
} from "./billingChain";
import { FALLBACK_DB_PLANS } from "../../src/lib/plans";

const TRIGGERS = `
CREATE TRIGGER trg_check_product_limit BEFORE INSERT ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.check_product_limit();
CREATE TRIGGER trg_check_room_limit BEFORE INSERT ON public.rooms
  FOR EACH ROW EXECUTE FUNCTION public.check_room_limit();
CREATE TRIGGER trg_check_category_limit BEFORE INSERT ON public.categories
  FOR EACH ROW EXECUTE FUNCTION public.check_category_limit();
`;

let open: PGlite | null = null;

async function create(): Promise<PGlite> {
  const pg = await createBillingChain([
    "20261208105000_enforce_plan_limits.sql",
  ]);
  open = pg;
  await pg.exec(TRIGGERS);
  return pg;
}

async function failure(pg: PGlite, sql: string): Promise<string | null> {
  try {
    await pg.exec(sql);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

const addProducts = (shop: string, n: number) =>
  `INSERT INTO public.products (shop_id) SELECT '${shop}' FROM generate_series(1, ${n});`;

afterEach(async () => {
  await open?.close();
  open = null;
});

describe("plan limits: nothing is unlimited", () => {
  it("every plan has real caps", async () => {
    const pg = await create();
    const r = await pg.query<{
      name: string;
      max_shops: number;
      max_products_per_shop: number;
      max_staff_per_shop: number;
      max_sales_per_month: number;
      max_rooms_per_shop: number;
      max_categories_per_owner: number;
    }>(`SELECT * FROM public.subscription_plans WHERE is_active`);
    expect(r.rows.length).toBeGreaterThanOrEqual(4);
    for (const p of r.rows) {
      for (const k of [
        "max_shops",
        "max_products_per_shop",
        "max_staff_per_shop",
        "max_sales_per_month",
        "max_rooms_per_shop",
        "max_categories_per_owner",
      ] as const) {
        expect(p[k], `${p.name}.${k}`).toBeLessThan(100_000);
      }
    }
  });

  it("Pro and the admin free grant are capped by their plan row", async () => {
    const pg = await create();
    const pro = await pg.query<{ max_products: number; max_shops: number }>(
      `SELECT * FROM public._shop_limits('${SHOP_PRO}')`,
    );
    expect(pro.rows[0]).toMatchObject({ max_products: 300, max_shops: 2 });
    const grant = await pg.query<{ max_products: number }>(
      `SELECT * FROM public._shop_limits('${SHOP_GRANT}')`,
    );
    expect(grant.rows[0].max_products).toBe(2000);
  });
});

describe("plan limits: enforcement", () => {
  it("blocks a Pro shop at its product cap (was unlimited)", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.subscription_plans SET max_products_per_shop = 5 WHERE name = 'pro'`,
    );
    await pg.exec(addProducts(SHOP_PRO, 5));
    expect(await failure(pg, addProducts(SHOP_PRO, 1))).toMatch(
      /product_limit_reached/,
    );
  });

  it("ignores archived products when counting", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.subscription_plans SET max_products_per_shop = 2 WHERE name = 'pro'`,
    );
    await pg.exec(addProducts(SHOP_PRO, 2));
    await pg.exec(
      `UPDATE public.products SET is_archived = true WHERE shop_id = '${SHOP_PRO}'`,
    );
    expect(await failure(pg, addProducts(SHOP_PRO, 1))).toBeNull();
  });

  it("an expired Pro owner falls back to Free limits", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.subscriptions SET status = 'expired', current_period_end = now() - interval '40 days'
        WHERE user_id = '${U_PRO}'`,
    );
    const r = await pg.query<{ max_products: number; max_shops: number }>(
      `SELECT * FROM public._shop_limits('${SHOP_PRO}')`,
    );
    expect(r.rows[0]).toMatchObject({ max_products: 50, max_shops: 1 });
    await pg.exec(addProducts(SHOP_PRO, 50));
    expect(await failure(pg, addProducts(SHOP_PRO, 1))).toMatch(
      /product_limit_reached/,
    );
  });

  it("caps rooms and categories on paid plans too", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.subscription_plans SET max_rooms_per_shop = 2, max_categories_per_owner = 2 WHERE name = 'pro'`,
    );
    await pg.exec(
      `INSERT INTO public.rooms (shop_id) VALUES ('${SHOP_PRO}'), ('${SHOP_PRO}')`,
    );
    expect(
      await failure(
        pg,
        `INSERT INTO public.rooms (shop_id) VALUES ('${SHOP_PRO}')`,
      ),
    ).toMatch(/room limit reached/);
    await pg.exec(
      `INSERT INTO public.categories (owner_id) VALUES ('${U_PRO}'), ('${U_PRO}')`,
    );
    expect(
      await failure(
        pg,
        `INSERT INTO public.categories (owner_id) VALUES ('${U_PRO}')`,
      ),
    ).toMatch(/category limit reached/);
  });

  it("blocks a fresh sale at the monthly cap but accepts offline replays up to a ceiling", async () => {
    const pg = await create();
    await pg.exec(
      `UPDATE public.subscription_plans SET max_sales_per_month = 3 WHERE name = 'pro'`,
    );
    const fresh = `INSERT INTO public.sales (shop_id, created_at) VALUES ('${SHOP_PRO}', now())`;
    const replay = `INSERT INTO public.sales (shop_id, created_at) VALUES ('${SHOP_PRO}', now() - interval '1 hour')`;
    await pg.exec(fresh);
    await pg.exec(fresh);
    await pg.exec(fresh);
    expect(await failure(pg, fresh)).toMatch(/sales_monthly_limit_reached/);
    // Replays are accepted past the cap...
    for (let i = 0; i < 10; i++) expect(await failure(pg, replay)).toBeNull();
    // ...but not without bound (cap 3 + max(10, 10%) = 13 sales in total).
    expect(await failure(pg, replay)).toMatch(/sales_monthly_limit_reached/);
  });

  it("helper functions are not callable by clients", async () => {
    const pg = await create();
    const r = await pg.query<{ ok: boolean }>(
      `SELECT has_function_privilege('authenticated', 'public._shop_limits(uuid)', 'EXECUTE') AS ok`,
    );
    expect(r.rows[0].ok).toBe(false);
  });
});

describe("hard-coded fallback plans must match the database", () => {
  it("FALLBACK_DB_PLANS equals the live plan rows (price, paid discount and every limit)", async () => {
    const pg = await create();
    for (const fb of FALLBACK_DB_PLANS) {
      const r = await pg.query<Record<string, number | string>>(
        `SELECT display_name, price_kes, annual_discount_pct, max_shops, max_products_per_shop,
                max_staff_per_shop, max_sales_per_month
           FROM public.subscription_plans WHERE name = '${fb.name}'`,
      );
      expect(r.rows, `plan ${fb.name} exists`).toHaveLength(1);
      expect(r.rows[0], `plan ${fb.name}`).toEqual({
        display_name: fb.display_name,
        price_kes: fb.price_kes,
        // The discount only means something on a paid plan (the Free row carries a column default).
        annual_discount_pct:
          fb.price_kes > 0
            ? fb.annual_discount_pct
            : r.rows[0].annual_discount_pct,
        max_shops: fb.max_shops,
        max_products_per_shop: fb.max_products_per_shop,
        max_staff_per_shop: fb.max_staff_per_shop,
        max_sales_per_month: fb.max_sales_per_month,
      });
    }
  });
});
