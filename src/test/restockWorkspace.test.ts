import { beforeEach, describe, expect, it } from "vitest";
import {
  UNASSIGNED,
  buildWorkspacePayload,
  groupLines,
  groupTotals,
  lineCents,
  parseCostText,
  reviewWarnings,
} from "@/lib/purchasing/restock";
import { useAuthStore } from "@/stores/authStore";
import {
  useRestockStore,
  useRestockWorkspace,
  workspaceKey,
  type AddLineInput,
} from "@/stores/restockStore";
import { act, renderHook } from "@testing-library/react";
import type { User } from "@supabase/supabase-js";

const A = "shop-a";
const item = (id: string, over: Record<string, unknown> = {}) => ({
  productId: id,
  name: "P" + id,
  locationId: "r1",
  currentQty: 2,
  ...over,
});

const K = workspaceKey("user-1", A);
/** The (user-1, shop-a) workspace with its actions bound to that key. */
const st = () => {
  const s = useRestockStore.getState();
  const w = s.workspaces[K] ?? {
    lines: [],
    newSuppliers: [],
    invoices: {},
    groupIds: {},
    batchId: "",
  };
  return {
    ...w,
    addLines: (items: AddLineInput[]) => s.addLines(K, items),
    updateLine: (l: string, patch: Parameters<typeof s.updateLine>[2]) =>
      s.updateLine(K, l, patch),
    setQuantity: (l: string, q: number) => s.setQuantity(K, l, q),
    applySuggestion: (l: string, q: number) => s.applySuggestion(K, l, q),
    addNewSupplier: (n: string, ph: string) => s.addNewSupplier(K, n, ph),
    setInvoice: (sk: string, patch: Parameters<typeof s.setInvoice>[2]) =>
      s.setInvoice(K, sk, patch),
    ensureGroupIds: () => s.ensureGroupIds(K),
  };
};

beforeEach(() => {
  useRestockStore.getState().clearAll();
  localStorage.clear();
  useAuthStore.setState({ user: null, shopId: null });
});

describe("cost parsing", () => {
  it("accepts up to 4 decimals only and never treats junk as zero", () => {
    expect(parseCostText("12.5")).toBe(12.5);
    expect(parseCostText("0.0001")).toBe(0.0001);
    for (const bad of ["", "-1", "1.23456", "abc", "1e3", "NaN"])
      expect(parseCostText(bad)).toBeNull();
    expect(lineCents(3, "10.005")).toBe(3002); // 30.015 -> 30.02 half up, like the database
    expect(lineCents(0, "5")).toBeNull();
  });
});

describe("grouping, totals, warnings", () => {
  it("groups by supplier and location; unknown cost makes the total an estimate", () => {
    const s = st();
    s.addLines([
      item("1", { supplierKey: "s1" }),
      item("2", { supplierKey: "s1" }),
      item("3", { supplierKey: "s2" }),
      item("4", { locationId: "r2", supplierKey: "s1" }),
    ]);
    const lines = st().lines;
    const groups = groupLines(lines);
    expect(groups).toHaveLength(3);
    const g = groups.find(
      (x) => x.supplierKey === "s1" && x.locationId === "r1",
    )!;
    st().updateLine(g.lines[0].key, {
      costMode: "new",
      unitCost: "100",
      quantity: 2,
    });
    st().updateLine(g.lines[1].key, { costMode: "unknown" });
    const g2 = groupLines(st().lines).find((x) => x.key === g.key)!;
    const t = groupTotals(g2);
    expect(t).toEqual({ knownCents: 20000, unknownLines: 1, isEstimate: true });
  });

  it("warns on missing supplier, cost and invoice; an unchosen cost blocks saving", () => {
    st().addLines([item("1"), item("2", { supplierKey: "s1" })]);
    const lines = st().lines;
    st().updateLine(lines[1].key, { costMode: "unknown" });
    const w = reviewWarnings(groupLines(st().lines), {});
    const kinds = w.map((x) => x.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "no-supplier",
        "no-cost",
        "no-invoice",
        "bad-line",
      ]),
    );
    expect(w.filter((x) => x.blocking)).toHaveLength(1); // line 1 has no cost decision yet
  });
});

describe("payload", () => {
  it("separate invoices per supplier; unassigned and new suppliers; unknown cost is flagged, never 0", () => {
    const s = st();
    const newKey = s.addNewSupplier("Fresh Ltd", "0700");
    s.addLines([
      item("1", { supplierKey: "s1" }),
      item("2", { supplierKey: newKey }),
      item("3"),
    ]);
    const [l1, l2, l3] = st().lines;
    const w = st();
    w.updateLine(l1.key, { costMode: "previous", unitCost: "50" });
    w.updateLine(l2.key, { costMode: "new", unitCost: "70" });
    w.updateLine(l3.key, { costMode: "unknown" });
    w.setInvoice("s1", { reference: "INV-1" });
    w.setInvoice(newKey, { reference: "INV-2" });
    const ids = st().ensureGroupIds();
    const cur = st();
    const payload = buildWorkspacePayload({
      lines: cur.lines,
      newSuppliers: cur.newSuppliers,
      invoices: cur.invoices,
      groupIds: ids,
      batchId: cur.batchId,
      today: "2026-12-03",
      mode: "ordered",
    });
    expect(payload).toHaveLength(3);
    const byInv = Object.fromEntries(
      payload.map((p) => [String(p.purchase.invoice_reference), p]),
    );
    expect(byInv["INV-1"].purchase.status).toBe("ordered");
    expect(byInv["INV-1"].items[0]).toMatchObject({
      unit_cost: 50,
      cost_source: "previous",
    });
    expect(byInv["INV-2"].new_supplier).toMatchObject({ name: "Fresh Ltd" });
    expect(byInv["INV-2"].purchase.supplier_id).toBeNull();
    const un = payload.find(
      (p) => p.purchase.supplier_id === null && !p.new_supplier,
    )!;
    expect(un.purchase.status).toBe("draft"); // no supplier: draft only, even in confirm mode
    expect(un.items[0]).toEqual(
      expect.objectContaining({ cost_unknown: true }),
    );
    expect(un.items[0]).not.toHaveProperty("unit_cost");
    expect(new Set(payload.map((p) => p.purchase.batch_id)).size).toBe(1);
  });
});

describe("workspace store (offline / persistence)", () => {
  it("never duplicates a line, keeps ids stable for retries, and a typed quantity beats a suggestion", () => {
    const s = st();
    s.addLines([item("1")]);
    s.addLines([item("1")]);
    expect(st().lines).toHaveLength(1);
    const k = st().lines[0].key;
    const id1 = st().ensureGroupIds();
    expect(st().ensureGroupIds()).toEqual(id1); // same ids on retry
    st().applySuggestion(k, 30);
    expect(st().lines[0].quantity).toBe(30);
    st().setQuantity(k, 7);
    st().applySuggestion(k, 99);
    expect(st().lines[0].quantity).toBe(7);
  });

  it("is persisted to local storage under user and shop so an offline reload keeps the list", () => {
    st().addLines([item("1")]);
    const saved = JSON.parse(
      localStorage.getItem("kazivida-restock-workspace") ?? "null",
    );
    expect(saved.version).toBe(2);
    expect(Object.keys(saved.state.workspaces)).toEqual([K]);
    expect(saved.state.workspaces[K].lines[0].costMode).toBe("unset");
  });

  it("UNASSIGNED is the default supplier", () => {
    st().addLines([item("1")]);
    expect(st().lines[0].supplierKey).toBe(UNASSIGNED);
  });
});

describe("invoice status", () => {
  it("mirrors the allowed transitions and lists only reachable choices", async () => {
    const m = await import("@/lib/purchasing/invoiceStatus");
    expect(m.invoiceStatusChoices("NOT_ISSUED")).toEqual([
      "NOT_ISSUED",
      "PENDING",
      "RECEIVED",
      "LOST",
    ]);
    expect(m.invoiceStatusChoices("RECEIVED")).toEqual(["RECEIVED", "LOST"]);
    expect(m.invoiceStatusChoices("LOST")).toEqual([
      "LOST",
      "PENDING",
      "RECEIVED",
    ]);
    expect(m.canChangeInvoiceStatus("RECEIVED", "NOT_ISSUED")).toBe(false);
    expect(m.canChangeInvoiceStatus("LOST", "NOT_ISSUED")).toBe(false);
    expect(m.canChangeInvoiceStatus("PENDING", "NOT_ISSUED")).toBe(true);
    expect(m.isInvoiceStatus("LOST")).toBe(true);
    expect(m.isInvoiceStatus("lost")).toBe(false);
  });

  it("warns differently for not issued, pending and lost, and sends the status per supplier", () => {
    const s = st();
    s.addLines([
      item("1", { supplierKey: "s1" }),
      item("2", { supplierKey: "s2" }),
      item("3", { supplierKey: "s3" }),
    ]);
    for (const l of st().lines)
      st().updateLine(l.key, { costMode: "new", unitCost: "5" });
    st().setInvoice("s2", { status: "PENDING" });
    st().setInvoice("s3", { status: "LOST", reference: "L-9" });
    const cur = st();
    const groups = groupLines(cur.lines);
    const msgs = reviewWarnings(groups, cur.invoices)
      .filter((w) => w.kind === "no-invoice")
      .map((w) => w.message);
    expect(msgs).toHaveLength(3);
    expect(msgs.some((m) => /not issued/.test(m))).toBe(true);
    expect(msgs.some((m) => /pending/.test(m))).toBe(true);
    expect(msgs.some((m) => /lost/.test(m))).toBe(true);
    const ids = cur.ensureGroupIds();
    const payload = buildWorkspacePayload({
      lines: cur.lines,
      newSuppliers: [],
      invoices: cur.invoices,
      groupIds: ids,
      batchId: cur.batchId,
      today: "2026-12-03",
      mode: "draft",
    });
    const by = Object.fromEntries(
      payload.map((p) => [
        String(p.purchase.supplier_id),
        p.purchase.invoice_status,
      ]),
    );
    expect(by).toEqual({ s1: undefined, s2: "PENDING", s3: "LOST" }); // untouched = server default NOT_ISSUED
  });
});

const asUser = (id: string | null, shopId: string | null) =>
  useAuthStore.setState({ user: id ? ({ id } as User) : null, shopId });

describe("draft isolation (user and shop)", () => {
  it("two users sharing a device never see each other's drafts", () => {
    asUser("u1", "shop-a");
    const first = renderHook(() => useRestockWorkspace());
    act(() => first.result.current.addLines([item("1")]));
    expect(first.result.current.lines).toHaveLength(1);
    // Another user signs in on the same device, same shop.
    act(() => asUser("u2", "shop-a"));
    expect(first.result.current.lines).toEqual([]);
    act(() => first.result.current.addLines([item("2")]));
    expect(first.result.current.lines.map((l) => l.productId)).toEqual(["2"]);
    // The first user returns: their draft is intact, theirs only.
    act(() => asUser("u1", "shop-a"));
    expect(first.result.current.lines.map((l) => l.productId)).toEqual(["1"]);
  });

  it("switching shops shows that shop's workspace, and switching back keeps the original draft", () => {
    asUser("u1", "shop-a");
    const h = renderHook(() => useRestockWorkspace());
    act(() => h.result.current.addLines([item("1")]));
    act(() => asUser("u1", "shop-b"));
    expect(h.result.current.lines).toEqual([]);
    act(() => h.result.current.addLines([item("9")]));
    act(() => asUser("u1", "shop-a"));
    expect(h.result.current.lines.map((l) => l.productId)).toEqual(["1"]);
    act(() => asUser("u1", "shop-b"));
    expect(h.result.current.lines.map((l) => l.productId)).toEqual(["9"]);
  });

  it("while auth is loading nothing is shown and writes are ignored (no stale flash)", () => {
    asUser("u1", "shop-a");
    const h = renderHook(() => useRestockWorkspace());
    act(() => h.result.current.addLines([item("1")]));
    act(() => asUser(null, "shop-a")); // persisted shop id present, user not yet re-fetched
    expect(h.result.current.ready).toBe(false);
    expect(h.result.current.lines).toEqual([]);
    act(() => h.result.current.addLines([item("2")]));
    expect(Object.keys(useRestockStore.getState().workspaces)).toEqual([
      workspaceKey("u1", "shop-a"),
    ]);
    act(() => asUser("u1", null)); // user known, shop not yet
    expect(h.result.current.ready).toBe(false);
    expect(h.result.current.lines).toEqual([]);
    act(() => asUser("u1", "shop-a"));
    expect(h.result.current.ready).toBe(true);
    expect(h.result.current.lines.map((l) => l.productId)).toEqual(["1"]); // legitimate draft survives
  });

  it("sign-out clears that user's workspaces in every shop and leaves other users' alone", () => {
    const s = useRestockStore.getState();
    s.addLines(workspaceKey("u1", "shop-a"), [item("1")]);
    s.addLines(workspaceKey("u1", "shop-b"), [item("2")]);
    s.addLines(workspaceKey("u2", "shop-a"), [item("3")]);
    s.clearForUser("u1");
    expect(Object.keys(useRestockStore.getState().workspaces)).toEqual([
      workspaceKey("u2", "shop-a"),
    ]);
    s.clearAll();
    expect(useRestockStore.getState().workspaces).toEqual({});
    expect(
      JSON.parse(localStorage.getItem("kazivida-restock-workspace") ?? "null")
        .state.workspaces,
    ).toEqual({});
  });

  it("an old (version 1) unowned workspace is discarded on load, never shown to a user", async () => {
    localStorage.setItem(
      "kazivida-restock-workspace",
      JSON.stringify({
        version: 1,
        state: { shopId: "shop-a", lines: [{ key: "x" }] },
      }),
    );
    await useRestockStore.persist.rehydrate();
    expect(useRestockStore.getState().workspaces).toEqual({});
  });
});
