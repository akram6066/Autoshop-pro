// @vitest-environment node
/**
 * /api/sync server-side guarantees:
 *   * a queued command executes only if owner_user_id === the authenticated
 *     caller (defence in depth behind the client-side owner filter);
 *   * infrastructure failures are labelled transient so the client keeps the
 *     entry pending without exhausting retries.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const USER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000b2";
const SHOP = "11111111-1111-4111-8111-111111111111";
const CMD = "22222222-2222-4222-8222-222222222222";

const { rpc } = vi.hoisted(() => ({
  rpc: vi.fn(),
}));
const supabase = {
  rpc,
  from: () => membershipQuery(),
};
const membershipQuery = () => ({
  select: () => ({
    eq: () => ({
      eq: () => ({
        single: async () => ({ data: { role: "staff" }, error: null }),
      }),
    }),
  }),
});

vi.mock("@/lib/api/with-auth", () => ({
  withAuth:
    (handler: (req: unknown, ctx: unknown) => Promise<Response>) =>
    (req: unknown) =>
      handler(req, { user: { id: USER }, supabase }),
}));
vi.mock("@/lib/api/rate-limit", () => ({
  enforceRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/api/logger", () => ({
  logRequest: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

async function call(command: Record<string, unknown>) {
  const { POST } = await import("@/app/api/sync/route");
  const res = await POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        shop_id: SHOP,
        commands: [
          {
            id: CMD,
            command: "MANAGE_CUSTOMER",
            payload: { op: "UPDATE", customer: { id: CMD, shop_id: SHOP } },
            created_at: "2026-11-12T08:00:00.000Z",
            ...command,
          },
        ],
      }),
    }),
  );
  return (await res.json()) as {
    results: Array<{
      id: string;
      success: boolean;
      error?: string;
      code?: string;
      transient?: boolean;
    }>;
  };
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: null, error: null });
});

describe("/api/sync owner enforcement", () => {
  it.each([
    ["another user's entry", { owner_user_id: OTHER }],
    ["an entry with no owner (old client / legacy)", {}],
    ["an entry with a null owner", { owner_user_id: null }],
  ])("refuses %s without executing it", async (_l, extra) => {
    const { results } = await call(extra);
    expect(results).toEqual([
      expect.objectContaining({
        id: CMD,
        success: false,
        code: "owner_mismatch",
      }),
    ]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("executes the authenticated user's own entry", async () => {
    const { results } = await call({ owner_user_id: USER });
    expect(results).toEqual([{ id: CMD, success: true }]);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe("/api/sync transient labelling", () => {
  it("marks a timeout / exception as transient", async () => {
    rpc.mockRejectedValueOnce(new Error("RPC timeout"));
    const { results } = await call({ owner_user_id: USER });
    expect(results[0]).toMatchObject({ success: false, transient: true });
  });

  it("marks transient Postgres SQLSTATEs (e.g. 40P01 deadlock) as transient", async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: { code: "40P01", message: "deadlock detected" },
    });
    const { results } = await call({ owner_user_id: USER });
    expect(results[0]).toMatchObject({ success: false, transient: true });
  });

  it("CREATE_VARIANTS is a single all-or-nothing database call (replays never overwrite: the function inserts ON CONFLICT DO NOTHING)", async () => {
    const variants = [{ id: CMD, product_id: CMD, size: "70Ah", quantity: 5 }];
    const { results } = await call({
      owner_user_id: USER,
      command: "CREATE_VARIANTS",
      payload: { productId: CMD, variants },
    });
    expect(results).toEqual([{ id: CMD, success: true }]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("create_product_variants", {
      p_variants: variants,
    });
  });

  it("does NOT mark business errors transient", async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: { code: "P0001", message: "Insufficient stock" },
    });
    const { results } = await call({ owner_user_id: USER });
    expect(results[0].success).toBe(false);
    expect(results[0]).not.toHaveProperty("transient");
  });
});
