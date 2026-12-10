/**
 * Deleting a location (Settings -> Locations):
 *  - the pre-check counts positive inventory-level quantities (archived products
 *    included) and products that use the room as default location (archived
 *    included); it is a friendlier message only, the database is authoritative;
 *  - a database refusal is shown as-is and is never reported as a success;
 *  - a delete that removed 0 rows (RLS refusal / already gone) is not a success;
 *  - an unreadable pre-check does not stop the attempt.
 * The refusal itself is tested on PostgreSQL in tests/db/roomDeleteGuard.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const SHOP = "11111111-1111-4111-8111-111111111111";
const ROOM = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

type Result = {
  data?: unknown;
  error?: {
    message: string;
    code?: string;
    details?: string | null;
    hint?: string | null;
  } | null;
  count?: number | null;
};
const h = vi.hoisted(() => ({
  results: {} as Record<string, Result>,
  calls: [] as Array<{ table: string; ops: Array<[string, unknown[]]> }>,
  localRooms: [] as Array<{ id: string; shop_id: string; name: string }>,
  seeded: [] as unknown[],
}));

function builder(table: string) {
  const rec = { table, ops: [] as Array<[string, unknown[]]> };
  h.calls.push(rec);
  const b: Record<string, unknown> = {};
  for (const m of [
    "select",
    "eq",
    "gt",
    "order",
    "delete",
    "insert",
    "update",
    "single",
  ]) {
    b[m] = (...args: unknown[]) => {
      rec.ops.push([m, args]);
      return b;
    };
  }
  b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
    const isDelete = rec.ops.some(([m]) => m === "delete");
    const key = `${table}${isDelete ? ":delete" : ""}`;
    return Promise.resolve(
      h.results[key] ?? { data: [], error: null, count: 0 },
    ).then(res, rej);
  };
  return b;
}
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ from: (t: string) => builder(t) }),
}));
vi.mock("@/lib/db/instance", () => ({
  getLocalRooms: async () => h.localRooms,
  seedRooms: async (_s: string, rooms: unknown[]) => {
    h.seeded.push(rooms);
  },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { toast } from "sonner";
import { RoomsSection } from "@/app/(shop)/settings/_components/RoomsSection";
import { checkRoomDeletable } from "@/hooks/useRooms";
import { friendlyError } from "@/lib/api/errors";
import { useAuthStore } from "@/stores/authStore";

const DB_REFUSAL =
  "Cannot delete this location: it still holds 7 unit(s) of stock. Move or adjust that stock to 0 first.";
const DB_BUSY =
  "This location is busy with another stock update. Wait a moment and try again.";

function renderSection() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <RoomsSection />
    </QueryClientProvider>,
  );
}
// a failed delete must never write a room list without the room (a refetch may re-seed the full list)
const stillListsRoom = () =>
  (h.seeded as Array<Array<{ id: string }>>).every((l) =>
    l.some((r) => r.id === ROOM),
  );
const callsTo = (table: string) => h.calls.filter((c) => c.table === table);
const clickDelete = async () => {
  const btn = await screen.findByLabelText("Delete Showroom");
  h.seeded.length = 0; // the room list's own fetch seeds the cache; only count what the delete does
  fireEvent.click(btn);
};

beforeEach(() => {
  h.calls.length = 0;
  h.seeded.length = 0;
  h.localRooms = [{ id: ROOM, shop_id: SHOP, name: "Showroom" }];
  h.results = {
    rooms: { data: h.localRooms, error: null },
    inventory_levels: { data: null, error: null, count: 0 },
    products: { data: null, error: null, count: 0 },
    "rooms:delete": { data: [{ id: ROOM }], error: null },
  };
  vi.mocked(toast.success).mockClear();
  useAuthStore.setState({ shopId: SHOP } as never);
});

describe("checkRoomDeletable (the pre-check)", () => {
  it("counts level rows with quantity > 0 of THIS shop and room, with no archived filter", async () => {
    h.results.inventory_levels = { error: null, count: 3 };
    h.results.products = { error: null, count: 2 };
    expect(await checkRoomDeletable(SHOP, ROOM)).toEqual({
      stockLines: 3,
      defaultFor: 2,
    });

    const lv = callsTo("inventory_levels")[0].ops;
    expect(lv).toContainEqual(["eq", ["room_id", ROOM]]);
    expect(lv).toContainEqual(["eq", ["shop_id", SHOP]]);
    expect(lv).toContainEqual(["gt", ["quantity", 0]]);
    const pr = callsTo("products")[0].ops;
    expect(pr).toContainEqual(["eq", ["room_id", ROOM]]);
    for (const [, args] of [...lv, ...pr])
      expect(args[0]).not.toBe("is_archived");
  });

  it("reports an unreadable count as null (so the caller still lets the database decide)", async () => {
    h.results.inventory_levels = {
      error: { message: "Failed to fetch" },
      count: null,
    };
    expect(await checkRoomDeletable(SHOP, ROOM)).toEqual({
      stockLines: null,
      defaultFor: 0,
    });
  });
});

describe("RoomsSection delete", () => {
  it("stock in the room: shown, and no delete request is sent", async () => {
    h.results.inventory_levels = { error: null, count: 2 };
    renderSection();
    await clickDelete();
    expect(
      await screen.findByText(
        /still holds stock \(2 item line\(s\), archived products included\)/,
      ),
    ).toBeInTheDocument();
    expect(
      callsTo("rooms").some((c) => c.ops.some(([m]) => m === "delete")),
    ).toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a product that uses the room as its default location (archived too): shown, no delete", async () => {
    h.results.products = { error: null, count: 1 };
    renderSection();
    await clickDelete();
    expect(
      await screen.findByText(
        /1 product\(s\), archived ones included, use this as their default location/,
      ),
    ).toBeInTheDocument();
    expect(
      callsTo("rooms").some((c) => c.ops.some(([m]) => m === "delete")),
    ).toBe(false);
  });

  it("the database refusal (stock the pre-check did not see) is shown verbatim and is NOT a success", async () => {
    h.results["rooms:delete"] = { data: null, error: { message: DB_REFUSAL } };
    renderSection();
    await clickDelete();
    expect(await screen.findByText(DB_REFUSAL)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(stillListsRoom()).toBe(true); // the local cache still lists the room
  });

  it("the 'busy, try again' refusal is shown verbatim too", async () => {
    h.results["rooms:delete"] = { data: null, error: { message: DB_BUSY } };
    renderSection();
    await clickDelete();
    expect(await screen.findByText(DB_BUSY)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("SQLSTATE 55P03 (PostgREST error shape): the retry message is shown, the room stays listed, nothing is reported as deleted, and a retry can succeed", async () => {
    h.results["rooms:delete"] = {
      data: null,
      error: { code: "55P03", message: DB_BUSY, details: null, hint: null },
    };
    renderSection();
    await clickDelete();
    expect(await screen.findByText(DB_BUSY)).toBeInTheDocument();
    expect(
      screen.queryByText(/Failed to delete location/),
    ).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Delete Showroom")).toBeInTheDocument(); // still listed and still deletable
    expect(stillListsRoom()).toBe(true);

    // the user retries once the other stock update has finished
    h.results["rooms:delete"] = { data: [{ id: ROOM }], error: null };
    fireEvent.click(screen.getByLabelText("Delete Showroom"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(DB_BUSY)).not.toBeInTheDocument(); // the stale error is cleared
  });

  it("a delete that removed 0 rows (RLS refusal / already gone) is NOT reported as deleted", async () => {
    h.results["rooms:delete"] = { data: [], error: null };
    renderSection();
    await clickDelete();
    expect(await screen.findByText(/was not deleted/)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    expect(stillListsRoom()).toBe(true);
  });

  it("an empty location is deleted: success once, local cache updated, rows requested with select()", async () => {
    h.localRooms = [
      { id: ROOM, shop_id: SHOP, name: "Showroom" },
      { id: OTHER, shop_id: SHOP, name: "Store" },
    ];
    renderSection();
    await clickDelete();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Location deleted."),
    );
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(h.seeded).toContainEqual([
      { id: OTHER, shop_id: SHOP, name: "Store" },
    ]); // written by the delete itself
    const del = callsTo("rooms").find((c) =>
      c.ops.some(([m]) => m === "delete"),
    )!;
    expect(del.ops.map(([m]) => m)).toContain("select"); // asks for the deleted rows back
    expect(del.ops).toContainEqual(["eq", ["shop_id", SHOP]]);
  });

  it("an unreadable pre-check does not stop the attempt: the database decides", async () => {
    h.results.inventory_levels = {
      error: { message: "Failed to fetch" },
      count: null,
    };
    h.results["rooms:delete"] = { data: null, error: { message: DB_REFUSAL } };
    renderSection();
    await clickDelete();
    expect(await screen.findByText(DB_REFUSAL)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("the database messages survive the error sanitizer", () => {
  it.each([DB_REFUSAL, DB_BUSY])("%s", (msg) => {
    expect(msg.length).toBeLessThanOrEqual(150);
    expect(friendlyError({ message: msg })).toBe(msg);
  });
});
