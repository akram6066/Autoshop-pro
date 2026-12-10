// @vitest-environment node
/**
 * CREATE_VARIANTS is ONE all-or-nothing database call.
 *
 * The command used to be a PostgREST upsert with ignoreDuplicates, followed by
 * a client-side read-back: a batch holding one id owned by another shop /
 * product still saved the other rows before the conflict was noticed. It now
 * calls create_product_variants (20261113170000), a function that raises on any
 * problem so the whole batch rolls back. It was SECURITY INVOKER (RLS applied as
 * the caller); 20261123120000 makes it SECURITY DEFINER because authenticated
 * can no longer write product_variants, and the function then checks shop
 * membership itself (and, for non-owners, that a new size is priced at its
 * product's price). The atomicity and authorization behaviour are tested
 * against the real function bodies in tests/db/createProductVariants.db.test.ts
 * (the INVOKER original) and tests/db/productVariantsDirectWrites.db.test.ts /
 * tests/db/variantUpdateDeleteRpcs.db.test.ts (the DEFINER version). These
 * tests pin the HANDLER: it makes that single call (no row-by-row or pre/post
 * reads) and reports the database's answer faithfully.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import { handlerFor } from "@/app/api/sync/_lib/commandHandlers";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";
import { isDeterministicBusinessError } from "@/lib/sync/syncProtocol";

const USER = "00000000-0000-4000-8000-0000000000aa";
const SHOP = "11111111-1111-4111-8111-111111111111";
const PROD = "33333333-3333-4333-8333-333333333331";
const V_A = "44444444-4444-4444-8444-444444444441";
const V_B = "44444444-4444-4444-8444-444444444442";

/** The conflict message exactly as the migration raises it (no drift). */
const DB_CONFLICT = (() => {
  const sql = readFileSync(
    resolve(
      __dirname,
      "../../supabase/migrations/20261113170000_scope_sync_idempotency_to_creator.sql",
    ),
    "utf8",
  );
  const m = /RAISE EXCEPTION '(Sync conflict: a variant id[^']*)'/.exec(sql);
  if (!m) throw new Error("variant conflict message not found in migration");
  return m[1];
})();

const variants = [
  { id: V_A, product_id: PROD, size: "205/55R16", quantity: 4 },
  { id: V_B, product_id: PROD, size: "225/45R17", quantity: 2 },
];

function fakeSupabase(rpcResult: unknown | Error = { data: 2, error: null }) {
  const rpc =
    rpcResult instanceof Error
      ? vi.fn().mockRejectedValue(rpcResult)
      : vi.fn().mockResolvedValue(rpcResult);
  const from = vi.fn();
  return { rpc, from, supabase: { rpc, from } as never };
}

async function run(supabase: never, payload: Record<string, unknown>) {
  return runSyncCommand(
    {
      id: "22222222-2222-4222-8222-222222222222",
      owner_user_id: USER,
      command: "CREATE_VARIANTS",
      payload,
      created_at: "2026-11-13T08:00:00.000Z",
    },
    { user: { id: USER } as never, supabase, shopId: SHOP },
  );
}

describe("CREATE_VARIANTS handler", () => {
  it("is registered as the live handler", () => {
    expect(handlerFor("CREATE_VARIANTS")).toBeTypeOf("function");
  });

  it("makes exactly ONE call, create_product_variants, with the batch untouched (no table access of its own)", async () => {
    const f = fakeSupabase();
    const r = await run(f.supabase, { productId: PROD, variants });
    expect(r.success).toBe(true);
    expect(f.rpc).toHaveBeenCalledTimes(1);
    expect(f.rpc).toHaveBeenCalledWith("create_product_variants", {
      p_variants: variants,
    });
    expect(f.from).not.toHaveBeenCalled();
  });

  it("a replay (the database reports 0 inserted) is a success", async () => {
    const f = fakeSupabase({ data: 0, error: null });
    expect((await run(f.supabase, { variants })).success).toBe(true);
  });

  it("the database's conflict reaches the client unchanged, permanent and not transient", async () => {
    const f = fakeSupabase({
      data: null,
      error: { code: "23505", message: DB_CONFLICT },
    });
    const r = await run(f.supabase, { variants });
    expect(r.success).toBe(false);
    expect(r.error).toBe(DB_CONFLICT);
    expect(r.transient).toBeUndefined();
    expect(isDeterministicBusinessError(r.error)).toBe(true);
    // One call, one failure: nothing is retried or compensated client-side.
    expect(f.rpc).toHaveBeenCalledTimes(1);
  });

  it("an RLS refusal is reported as an error, not as a conflict and not as success", async () => {
    const f = fakeSupabase({
      data: null,
      error: {
        code: "42501",
        message:
          'new row violates row-level security policy for table "product_variants"',
      },
    });
    const r = await run(f.supabase, { variants });
    expect(r.success).toBe(false);
    expect(r.error).not.toBe(DB_CONFLICT);
  });

  it("a database timeout is transient (kept pending without using up attempts)", async () => {
    const f = fakeSupabase({
      data: null,
      error: { code: "57014", message: "canceling statement due to timeout" },
    });
    expect(await run(f.supabase, { variants })).toMatchObject({
      success: false,
      transient: true,
    });
  });

  it("an exception or RPC timeout is transient too", async () => {
    const f = fakeSupabase(new Error("RPC timeout"));
    expect(await run(f.supabase, { variants })).toMatchObject({
      success: false,
      transient: true,
    });
  });
});
