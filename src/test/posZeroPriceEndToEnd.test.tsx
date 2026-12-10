/**
 * End to end through the real POS page, cart, price override UI and
 * useRecordSale (only the network edge is faked): staff adds a KES 0 product,
 * enters a selling price, applies a discount / markup on top, checks out. The
 * record_sale payload must carry the ACTUAL selling price (never 0), nothing
 * restricts staff pricing above or below catalog, and the Activity feed (read
 * back from the same fake database, Activity code untouched) shows the real
 * total.
 */
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const fake = vi.hoisted(() => {
  const tables: Record<string, Record<string, unknown>[]> = {};
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  function builder(table: string) {
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "gte", "in", "order", "limit"])
      b[m] = () => b;
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve({
        data: tables[table] ?? [],
        count: (tables[table] ?? []).length,
        error: null,
      });
    return b;
  }
  const client = {
    from: (t: string) => builder(t),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === "record_sale") {
        // What the database function stores for the Activity feed's source.
        (tables.sales ??= []).push(args.p_sale as Record<string, unknown>);
      }
      return { data: null, error: null };
    },
  };
  return { tables, rpcCalls, client, products: [] as unknown[] };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/lib/monitoring/sentry", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({ createClient: () => fake.client }));
vi.mock("@/lib/db/instance", () => ({
  getDb: () => ({}),
  getPendingDeductions: vi.fn(),
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({ shopId: "s1", user: { id: "staff-1" }, role: "staff" }),
  selectShopId: (s: { shopId: string }) => s.shopId,
  selectUser: (s: { user: unknown }) => s.user,
}));
vi.mock("@/hooks/useProducts", () => ({
  useProducts: () => ({ data: fake.products, isLoading: false }),
}));
vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: [] }),
}));
vi.mock("@/hooks/useRooms", () => ({ useRooms: () => ({ data: [] }) }));
vi.mock("@/hooks/useInventoryLevels", () => ({
  useInventoryLevels: () => ({ data: [] }),
}));
vi.mock("@/hooks/useVariants", () => ({
  useShopVariants: () => ({ data: [] }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ sub: null }),
}));
vi.mock("@/hooks/useShopLimits", () => ({
  useShopLimits: () => ({ limits: null, limitsLoading: false }),
}));
vi.mock("@/hooks/useCustomers", () => ({
  useCustomers: () => ({ data: [] }),
  useCreateCustomer: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/app/(shop)/pos/_components/ProductGrid", () => ({
  ProductGrid: ({
    products,
    onAdd,
  }: {
    products: { id: string; name: string }[];
    onAdd: (p: unknown) => void;
  }) => (
    <div>
      {products.map((p) => (
        <button key={p.id} onClick={() => onAdd(p)}>{`add ${p.name}`}</button>
      ))}
    </div>
  ),
}));
vi.mock("@/app/(shop)/pos/_components/MobileCartBar", () => ({
  MobileCartBar: () => null,
}));

import POSPage from "@/app/(shop)/pos/page";
import { fetchActivity } from "@/app/(shop)/activity/_lib/fetchActivity";

const product = (id: string, name: string, price: number) => ({
  id,
  shop_id: "s1",
  name,
  sku: id,
  category: "Tire",
  quantity: 20,
  min_stock: 1,
  price,
  size: null,
  room_id: "r1",
  is_archived: false,
  updated_at: "",
});

function renderPage() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <POSPage />
    </QueryClientProvider>,
  );
}

async function add(name: string) {
  fireEvent.click(screen.getByText(`add ${name}`));
  await waitFor(() =>
    expect(screen.getAllByTitle("Override price").length).toBeGreaterThan(0),
  );
}

/** Opens the override editor of the n-th cart line and saves price + reason. */
function overrideLine(index: number, price: string, reason: string) {
  fireEvent.click(screen.getAllByTitle("Override price")[index]);
  fireEvent.change(screen.getByPlaceholderText("New price"), {
    target: { value: price },
  });
  fireEvent.change(screen.getByPlaceholderText("Reason (required)"), {
    target: { value: reason },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

const charge = () =>
  fireEvent.click(screen.getByRole("button", { name: /^Charge/ }));
const saleCall = () => fake.rpcCalls.find((c) => c.fn === "record_sale")!;

beforeEach(() => {
  sessionStorage.clear();
  fake.rpcCalls.length = 0;
  for (const k of Object.keys(fake.tables)) delete fake.tables[k];
  fake.products = [
    product("p-zero", "Unpriced Tyre", 0),
    product("p-priced", "Battery", 500),
  ];
});

describe("KES 0 product sold end to end by staff", () => {
  it("manual price + discount + markup: the payload carries the real selling prices, never 0", async () => {
    renderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    }); // cart hydration

    // 1. Staff adds the unpriced product (marked) and a normally priced one.
    await add("Unpriced Tyre");
    expect(screen.getByTestId("unpriced-badge")).toBeInTheDocument();
    await add("Battery");

    // 2. Staff enters a manual selling price for the KES 0 product...
    overrideLine(0, "1000", "price agreed with customer");
    expect(screen.queryByTestId("unpriced-badge")).toBeNull();
    // ...then gives a discount on it (below what they first entered),
    overrideLine(0, "900", "discount for regular customer");
    // and a markup on the catalog-priced one (above catalog 500).
    overrideLine(1, "650", "express fitting");

    // A second unit of the unpriced tyre must NOT reset its manual price.
    fireEvent.click(screen.getByText("add Unpriced Tyre"));
    await waitFor(() => expect(screen.getAllByText(/each/).length).toBe(1));

    // 3. Checkout succeeds with no zero-price prompt.
    charge();
    await waitFor(() => expect(saleCall()).toBeDefined());
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // 4. The payload sent to record_sale: actual selling prices.
    const sale = saleCall().args.p_sale as Record<string, unknown>;
    const items = saleCall().args.p_items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    const tyre = items.find((i) => i.product_id === "p-zero")!;
    const battery = items.find((i) => i.product_id === "p-priced")!;
    expect(tyre).toMatchObject({
      unit_price: 900,
      quantity: 2,
      original_price: 0,
      override_reason: "discount for regular customer",
    });
    expect(battery).toMatchObject({
      unit_price: 650,
      quantity: 1,
      original_price: 500,
      override_reason: "express fitting",
    });
    expect(items.every((i) => (i.unit_price as number) > 0)).toBe(true);
    expect(sale.total_amount).toBe(2 * 900 + 650); // 2450, not 0
    expect(sale.total_amount).toBe(
      items.reduce(
        (s, i) => s + (i.quantity as number) * (i.unit_price as number),
        0,
      ),
    );
    expect(sale).toMatchObject({
      shop_id: "s1",
      user_id: "staff-1",
      payment_method: "cash",
      amount_paid: 2450,
    });
  });

  it("the Activity feed (unchanged code) shows the real total of that sale", async () => {
    renderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await add("Unpriced Tyre");
    overrideLine(0, "1200", "agreed");
    charge();
    await waitFor(() => expect(saleCall()).toBeDefined());

    const events = await fetchActivity("s1");
    const saleEvents = events.filter((e) => e.type === "SALE");
    expect(saleEvents).toHaveLength(1);
    expect(saleEvents[0].label).toBe("Recorded a sale");
    expect(saleEvents[0].detail).toMatch(/1,?200/);
    expect(saleEvents[0].detail).not.toMatch(/\b0\.00$|^KES 0$/);
    expect(saleEvents[0].extraDetail).toBe("Paid via cash");
  });

  it("existing Activity records are read exactly as before (sales, shape and values)", async () => {
    fake.tables.sales = [
      {
        id: "old-1",
        total_amount: 4500,
        payment_method: "mpesa",
        created_at: "2026-11-20T10:00:00Z",
        user_id: "u9",
      },
      {
        id: "old-2",
        total_amount: 0,
        payment_method: "cash",
        created_at: "2026-11-19T10:00:00Z",
        user_id: "u9",
      },
    ];
    const events = await fetchActivity("s1");
    const sales = events.filter((e) => e.type === "SALE");
    expect(sales.map((e) => e.id)).toEqual(["sale-old-1", "sale-old-2"]);
    expect(sales[0]).toMatchObject({
      label: "Recorded a sale",
      extraDetail: "Paid via mpesa",
      severity: "info",
    });
    expect(sales[0].detail).toMatch(/4,?500/);
    // A historical zero-total sale stays visible as recorded (nothing is rewritten).
    expect(sales[1].detail).toMatch(/0/);
  });

  it("without a manual price the unpriced line is stopped, nothing reaches record_sale", async () => {
    renderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await add("Unpriced Tyre");
    charge();
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(fake.rpcCalls.find((c) => c.fn === "record_sale")).toBeUndefined();
  });
});

// Payment flows with a zero total (findings documented in the audit report):
// POS "M-Pesa" is only a payment-method label (no STK push; Daraja is used for
// subscription billing only), so a zero total never reaches a payment provider.
describe("zero totals across payment methods", () => {
  async function zeroCart() {
    renderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await add("Unpriced Tyre");
  }
  const pick = (re: RegExp) =>
    fireEvent.click(screen.getByRole("button", { name: re }));

  it("M-Pesa: asked first; once confirmed it records payment_method mpesa, total 0, no external call", async () => {
    await zeroCart();
    pick(/m-?pesa/i);
    charge();
    fireEvent.click(
      await screen.findByRole("button", { name: /sell at kes 0/i }),
    );
    await waitFor(() => expect(saleCall()).toBeDefined());
    expect(saleCall().args.p_sale).toMatchObject({
      payment_method: "mpesa",
      total_amount: 0,
      amount_paid: 0,
    });
    expect(fake.rpcCalls.every((c) => c.fn === "record_sale")).toBe(true);
  });

  it("Partial: a part-payment of a zero total is rejected before anything else (no prompt, no sale)", async () => {
    await zeroCart();
    pick(/part/i);
    charge();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(saleCall()).toBeUndefined();
  });

  it("Credit without a customer is still refused first (no prompt, no sale)", async () => {
    await zeroCart();
    pick(/credit/i);
    charge();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(saleCall()).toBeUndefined();
  });
});
