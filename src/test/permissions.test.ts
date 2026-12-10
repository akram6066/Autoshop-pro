import { beforeEach, describe, expect, it } from "vitest";
import { filterNav, NAV } from "@/lib/nav";
import {
  PERMISSION_DEFAULTS,
  PERMISSION_KEYS,
  PERMISSION_PRESETS,
  canDo,
  effectivePermissions,
  matchingPreset,
  normalizePermissions,
} from "@/lib/permissions";
import { canSetPrices } from "@/lib/products/pricePolicy";
import { useAuthStore, selectCan, selectPermissions } from "@/stores/authStore";

describe("canDo (mirrors public.member_can)", () => {
  it("owners can do everything, even with every permission switched off", () => {
    const off = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, false]));
    for (const k of PERMISSION_KEYS.filter((k) => k !== "read_only"))
      expect(canDo("owner", off, k)).toBe(true);
  });

  it("staff get today's behaviour until the owner decides otherwise", () => {
    for (const k of PERMISSION_KEYS) {
      expect(canDo("staff", null, k)).toBe(PERMISSION_DEFAULTS[k]);
      expect(canDo("staff", {}, k)).toBe(PERMISSION_DEFAULTS[k]);
    }
    expect(PERMISSION_DEFAULTS).toMatchObject({
      void_sales: false,
      manage_products: false,
      manage_prices: false,
      manage_purchases: false,
      view_reports: false,
      adjust_stock: true,
      process_returns: true,
      delete_customers: true,
    });
  });

  it("an explicit grant or limit beats the default; no role means nothing", () => {
    expect(canDo("staff", { void_sales: true }, "void_sales")).toBe(true);
    expect(canDo("staff", { adjust_stock: false }, "adjust_stock")).toBe(false);
    expect(canDo(null, { void_sales: true }, "void_sales")).toBe(false);
    expect(canDo(undefined, null, "adjust_stock")).toBe(false);
  });

  it("normalizePermissions ignores unknown keys and non-booleans", () => {
    expect(
      normalizePermissions({ void_sales: true, x: true, adjust_stock: "no" }),
    ).toEqual({ void_sales: true });
    expect(normalizePermissions(null)).toEqual({});
    expect(normalizePermissions([true])).toEqual({});
  });

  it("the Supervisor preset can void and delete but never sees reports or changes prices", () => {
    const sup = PERMISSION_PRESETS.find((p) => p.id === "supervisor")!;
    expect(sup.permissions.void_sales).toBe(true);
    expect(sup.permissions.manage_products).toBe(true);
    expect(sup.permissions.view_reports).toBe(false);
    expect(sup.permissions.manage_prices).toBe(false);
  });

  it("view-only is a restriction: staff with it set are view-only, owners never are", () => {
    expect(canDo("staff", { read_only: true }, "read_only")).toBe(true);
    expect(canDo("staff", {}, "read_only")).toBe(false);
    expect(canDo("owner", { read_only: true }, "read_only")).toBe(false);
    expect(canDo(null, { read_only: true }, "read_only")).toBe(false);
    const viewer = PERMISSION_PRESETS.find((p) => p.id === "viewer")!;
    expect(viewer.permissions.read_only).toBe(true);
    expect(
      PERMISSION_PRESETS.filter((p) => p.id !== "viewer").every(
        (p) => p.permissions.read_only === false,
      ),
    ).toBe(true);
  });

  it("presets are complete, and matchingPreset recognises them but not a custom mix", () => {
    for (const p of PERMISSION_PRESETS) {
      expect(Object.keys(p.permissions).sort()).toEqual(
        [...PERMISSION_KEYS].sort(),
      );
      expect(matchingPreset(p.permissions)).toBe(p.id);
    }
    expect(
      matchingPreset({
        ...PERMISSION_PRESETS[0].permissions,
        void_sales: true,
      }),
    ).toBeNull();
    expect(effectivePermissions({ void_sales: true }).adjust_stock).toBe(true);
  });
});

describe("price policy honours the grant", () => {
  it("a staff member with manage_prices may set prices; without it they may not", () => {
    expect(canSetPrices({ role: "staff", granted: true })).toBe(true);
    expect(canSetPrices({ role: "staff", granted: false })).toBe(false);
    expect(canSetPrices({ role: "staff" })).toBe(false);
    expect(canSetPrices({ role: "owner" })).toBe(true);
  });
});

describe("nav", () => {
  const labels = (ctx: Parameters<typeof filterNav>[1]) =>
    filterNav(NAV, ctx).flatMap((i) => [
      i.label,
      ...(i.children ?? []).map((c) => c.label),
    ]);
  const staff = { role: "staff", isPaidPlan: true, shopCount: 1 };

  it("staff see none of the owner pages by default", () => {
    const l = labels(staff);
    for (const x of [
      "Reports",
      "Activity",
      "Purchases",
      "Suppliers",
      "Settings",
      "Billing",
    ])
      expect(l).not.toContain(x);
  });

  it("view_reports opens Reports only; manage_purchases opens Purchases and Suppliers only", () => {
    const r = labels({ ...staff, permissions: { view_reports: true } });
    expect(r).toContain("Reports");
    expect(r).not.toContain("Activity");
    expect(r).not.toContain("Purchases");
    const p = labels({ ...staff, permissions: { manage_purchases: true } });
    expect(p).toEqual(expect.arrayContaining(["Purchases", "Suppliers"]));
    expect(p).not.toContain("Reports");
  });

  it("still honours the purchasing switch and the paid-plan rule for a granted member", () => {
    expect(
      labels({
        ...staff,
        permissions: { manage_purchases: true },
        purchasingEnabled: false,
      }),
    ).not.toContain("Purchases");
    expect(
      labels({
        ...staff,
        isPaidPlan: false,
        permissions: { view_reports: true },
      }),
    ).not.toContain("Reports");
  });

  it("Transfers is hidden once adjust_stock is withdrawn, and shown to owners and to staff by default", () => {
    expect(labels(staff)).toContain("Transfers");
    expect(
      labels({ ...staff, permissions: { adjust_stock: false } }),
    ).not.toContain("Transfers");
    expect(
      labels({
        role: "owner",
        isPaidPlan: true,
        shopCount: 1,
        permissions: { adjust_stock: false },
      }),
    ).toContain("Transfers");
  });

  it("settings and billing never open to staff, whatever they were granted", () => {
    const all = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true]));
    const l = labels({ ...staff, permissions: all });
    expect(l).not.toContain("Settings");
    expect(l).not.toContain("Billing");
  });
});

describe("auth store", () => {
  beforeEach(() => useAuthStore.getState().reset());

  it("applies the map only to the shop it was loaded for, and clears it on a shop switch", () => {
    const st = useAuthStore.getState();
    useAuthStore.setState({ role: "staff", shopId: "A" });
    st.setPermissions("A", { void_sales: true });
    expect(selectCan("void_sales")(useAuthStore.getState())).toBe(true);
    useAuthStore.setState({ shopId: "B" });
    expect(selectPermissions(useAuthStore.getState())).toBeNull();
    expect(selectCan("void_sales")(useAuthStore.getState())).toBe(false);
  });

  it("owners always can, and the map is persisted for offline use", () => {
    useAuthStore.setState({ role: "owner", shopId: "A" });
    expect(selectCan("void_sales")(useAuthStore.getState())).toBe(true);
    useAuthStore.getState().setPermissions("A", { adjust_stock: false });
    const saved = useAuthStore.persist.getOptions().partialize!(
      useAuthStore.getState(),
    ) as Record<string, unknown>;
    expect(saved.permissions).toEqual({ adjust_stock: false });
    expect(saved.permissionsShopId).toBe("A");
  });
});
