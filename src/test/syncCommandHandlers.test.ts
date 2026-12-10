/**
 * /api/sync command dispatch (src/app/api/sync/_lib): every command the
 * client queues has a handler, anything else is "Unknown command", and the
 * owner / transient classification is unchanged by the route split.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import { handlerFor } from "@/app/api/sync/_lib/commandHandlers";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";
import type { SyncCommandType } from "@/types/app";

const USER = "00000000-0000-4000-8000-0000000000aa";
const SHOP = "11111111-1111-4111-8111-111111111111";
const CMD_ID = "22222222-2222-4222-8222-222222222222";

/** Commands the current client enqueues (hooks/use*.ts). */
const LIVE_COMMANDS = [
  "RECORD_SALE",
  "RECORD_CUSTOMER_PAYMENT",
  "PROCESS_CUSTOMER_RETURN",
  "RECORD_STOCK_MOVEMENT",
  "RECORD_INVENTORY_MOVEMENT",
  "MANAGE_PRODUCT",
  "MANAGE_CUSTOMER",
  "CREATE_VARIANTS",
  "TRANSFER_STOCK",
] as const satisfies readonly SyncCommandType[];

function fakeSupabase(rpcResult: unknown = { data: null, error: null }) {
  const rpc = vi.fn().mockResolvedValue(rpcResult);
  return { rpc, supabase: { rpc } as never };
}

function command(command: string, payload: Record<string, unknown> = {}) {
  return {
    id: CMD_ID,
    owner_user_id: USER,
    command,
    payload,
    created_at: "2026-11-13T08:00:00.000Z",
  };
}

const ctx = (supabase: never) => ({
  user: { id: USER } as never,
  supabase,
  shopId: SHOP,
});

describe("sync command dispatch", () => {
  it.each(LIVE_COMMANDS)("%s has a handler", (c) => {
    expect(handlerFor(c)).toBeTypeOf("function");
  });

  it.each([
    "TRANSFER_LOCATION",
    "LEGACY_INSERT",
    "LEGACY_UPDATE",
    "LEGACY_DELETE",
    // Object prototype keys must not resolve to inherited methods.
    "toString",
    "constructor",
    "hasOwnProperty",
    "__proto__",
  ])("%s has no handler and fails as an unknown command", async (c) => {
    expect(handlerFor(c)).toBeUndefined();
    const { rpc, supabase } = fakeSupabase();
    const r = await runSyncCommand(command(c), ctx(supabase));
    expect(r).toEqual({
      id: CMD_ID,
      success: false,
      error: `Unknown command: ${c}`,
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses another user's command before calling Supabase", async () => {
    const { rpc, supabase } = fakeSupabase();
    const r = await runSyncCommand(
      { ...command("RECORD_SALE"), owner_user_id: SHOP },
      ctx(supabase),
    );
    expect(r).toMatchObject({ success: false, code: "owner_mismatch" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("RECORD_INVENTORY_MOVEMENT falls back to the queue entry id as idempotency_key", async () => {
    const { rpc, supabase } = fakeSupabase();
    const r = await runSyncCommand(
      command("RECORD_INVENTORY_MOVEMENT", { movement: { id: "m1" } }),
      ctx(supabase),
    );
    expect(r).toEqual({ id: CMD_ID, success: true });
    expect(rpc).toHaveBeenCalledWith("record_inventory_movement", {
      p_movement: { id: "m1", idempotency_key: CMD_ID },
    });
  });

  it("a transient SQLSTATE (40P01 deadlock) is flagged transient", async () => {
    const { supabase } = fakeSupabase({
      data: null,
      error: { code: "40P01", message: "deadlock detected" },
    });
    const r = await runSyncCommand(command("RECORD_SALE"), ctx(supabase));
    expect(r).toMatchObject({ success: false, transient: true });
  });

  it("a thrown exception is transient", async () => {
    const rpc = vi.fn().mockRejectedValue(new Error("boom"));
    const r = await runSyncCommand(
      command("RECORD_CUSTOMER_PAYMENT"),
      ctx({ rpc } as never),
    );
    expect(r).toMatchObject({ success: false, transient: true });
  });

  it("an invalid TRANSFER_STOCK payload fails without calling Supabase and is not transient", async () => {
    const { rpc, supabase } = fakeSupabase();
    const r = await runSyncCommand(command("TRANSFER_STOCK"), ctx(supabase));
    expect(r).toEqual({
      id: CMD_ID,
      success: false,
      error: "Transfer payload is invalid",
    });
    expect(rpc).not.toHaveBeenCalled();
  });
});
